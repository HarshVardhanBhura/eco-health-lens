// Rewrites the PP-OCRv4 recognition model from ONNX opset 9 to opset 11, so
// ONNX Runtime's native WebGPU backend can run its Clip nodes. Opset 9's Clip
// takes min and max as attributes, a form that backend has no kernel for, so
// each of the model's 28 Clips ran on the CPU with a copy off and back onto the
// GPU. Between opsets 9 and 11 only two of the model's ops changed form:
//   - Clip-11 takes min and max as inputs (here scalar initializers holding the
//     same 4 bytes as the attributes);
//   - Slice-10 takes starts, ends and axes as inputs (1-D int64 initializers).
// Everything else is copied byte for byte, so the math is unchanged.
//
// withArgmax then ends the model with each time step's best character and its
// score, so the 6,625 scores per step (tens of MB per batch) stay on the GPU.
// Usage: node rewrite-rec-model.mjs <in.onnx> <out.onnx> [--argmax]   (make-models.mjs runs it)
import { readFileSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';

// Ops whose opset-9 form means the same at opset 11 (from the ONNX changelog:
// at most negative axes became allowed, or an attribute was added whose
// default keeps the old behaviour). Any other op stops the rewrite.
const UNCHANGED = new Set([
  'Add', 'AveragePool', 'BatchNormalization', 'Cast', 'Concat', 'Constant', 'Conv', 'Div',
  'GlobalAveragePool', 'HardSigmoid', 'MatMul', 'Mul', 'Pow', 'ReduceMean', 'Relu', 'Reshape',
  'Shape', 'Sigmoid', 'Softmax', 'Sqrt', 'Squeeze', 'Sub', 'Transpose',
]);
const FLOAT = 1;
const INT64 = 7;
// The outputs withArgmax gives the model; patch-ocr-common.mjs decodes them.
export const ARGMAX_OUTPUTS = { chars: 'ocr_char', scores: 'ocr_score' };

// --- Protobuf wire format: just enough to copy fields and write new ones ---

function readVarint(buf, pos) {
  let value = 0n;
  let shift = 0n;
  let byte;
  do {
    byte = buf[pos++];
    value |= BigInt(byte & 0x7f) << shift;
    shift += 7n;
  } while (byte & 0x80);
  return [value, pos];
}

function varint(value) {
  let v = BigInt.asUintN(64, BigInt(value));
  const bytes = [];
  do {
    const low = Number(v & 0x7fn);
    v >>= 7n;
    bytes.push(v ? low | 0x80 : low);
  } while (v);
  return Buffer.from(bytes);
}

/** A message's fields, in order, each with the exact bytes it was written as. */
function readFields(buf) {
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    const start = pos;
    let tag;
    [tag, pos] = readVarint(buf, pos);
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    let value;
    if (wire === 0) {
      [value, pos] = readVarint(buf, pos);
    } else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;
      value = buf.subarray(pos, pos + size);
      pos += size;
    } else if (wire === 2) {
      let length;
      [length, pos] = readVarint(buf, pos);
      value = buf.subarray(pos, pos + Number(length));
      pos += Number(length);
    } else {
      throw new Error(`rewrite: unsupported protobuf wire type ${wire}`);
    }
    out.push({ field, wire, value, bytes: buf.subarray(start, pos) });
  }
  return out;
}

const key = (field, wire) => varint((BigInt(field) << 3n) | BigInt(wire));
const bytesField = (field, payload) => Buffer.concat([key(field, 2), varint(payload.length), payload]);
const stringField = (field, text) => bytesField(field, Buffer.from(text, 'utf8'));
const varintField = (field, value) => Buffer.concat([key(field, 0), varint(value)]);

/** TensorProto: dims (1), data_type (2), name (8), raw_data (9). */
const tensor = (name, dataType, dims, raw) =>
  Buffer.concat([...dims.map((d) => varintField(1, d)), varintField(2, dataType), stringField(8, name), bytesField(9, raw)]);

const int64s = (values) => {
  const raw = Buffer.alloc(values.length * 8);
  values.forEach((v, i) => raw.writeBigInt64LE(v, i * 8));
  return raw;
};

// --- ONNX messages (field numbers from onnx.proto) ---

/** AttributeProto: name (1), f (2), i (3), ints (8). */
function readAttribute(buf) {
  const attr = { name: '', floatBytes: null, ints: [] };
  for (const f of readFields(buf)) {
    if (f.field === 1) attr.name = f.value.toString('utf8');
    else if (f.field === 2) attr.floatBytes = Buffer.from(f.value);
    else if (f.field === 8 && f.wire === 2) {
      for (let p = 0; p < f.value.length; ) {
        let v;
        [v, p] = readVarint(f.value, p);
        attr.ints.push(BigInt.asIntN(64, v));
      }
    } else if (f.field === 8) attr.ints.push(BigInt.asIntN(64, f.value));
  }
  return attr;
}

/** NodeProto: input (1), output (2), name (3), op_type (4), attribute (5). */
function readNode(buf) {
  const node = { inputs: [], outputs: [], name: '', opType: '', attrs: new Map(), fields: readFields(buf) };
  for (const f of node.fields) {
    if (f.field === 1) node.inputs.push(f.value.toString('utf8'));
    else if (f.field === 2) node.outputs.push(f.value.toString('utf8'));
    else if (f.field === 3) node.name = f.value.toString('utf8');
    else if (f.field === 4) node.opType = f.value.toString('utf8');
    else if (f.field === 5) {
      const attr = readAttribute(f.value);
      node.attrs.set(attr.name, { ...attr, field: f });
    }
  }
  return node;
}

/**
 * The node with the named attributes dropped and extra inputs appended (after
 * its own, so input order holds), plus the initializers those inputs name.
 */
function withInputs(node, dropAttrs, extra) {
  const dropped = new Set(dropAttrs.map((name) => node.attrs.get(name)?.field).filter(Boolean));
  const kept = node.fields.filter((f) => !dropped.has(f)).map((f) => f.bytes);
  return {
    node: Buffer.concat([...kept, ...extra.map((e) => stringField(1, e.name))]),
    initializers: extra.filter((e) => e.tensor).map((e) => e.tensor),
  };
}

function rewriteNode(node) {
  const base = node.outputs[0];
  if (node.opType === 'Clip') {
    // An attribute left out keeps its side unclipped; so does an empty input.
    const bound = (side) => {
      const attr = node.attrs.get(side);
      if (!attr) return { name: '' };
      const name = `${base}__clip_${side}`;
      // A float attribute written without a value is 0.
      return { name, tensor: tensor(name, FLOAT, [], attr.floatBytes || Buffer.alloc(4)) };
    };
    return withInputs(node, ['min', 'max'], [bound('min'), bound('max')]);
  }
  if (node.opType === 'Slice') {
    const list = (attrName) => {
      const name = `${base}__slice_${attrName}`;
      const values = node.attrs.get(attrName).ints;
      return { name, tensor: tensor(name, INT64, [values.length], int64s(values)) };
    };
    const extra = [list('starts'), list('ends')];
    if (node.attrs.has('axes')) extra.push(list('axes'));
    return withInputs(node, ['starts', 'ends', 'axes'], extra);
  }
  return null;
}

/** The names of a graph's values: node outputs and initializers. */
function valueNames(fields) {
  const names = new Set();
  for (const f of fields) {
    if (f.field === 1) for (const out of readNode(f.value).outputs) names.add(out);
    if (f.field === 5) for (const g of readFields(f.value)) if (g.field === 8) names.add(g.value.toString('utf8'));
  }
  return names;
}

/** GraphProto: node (1), name (2), initializer (5), input (11), output (12), value_info (13). */
function rewriteGraph(buf, counts) {
  const fields = readFields(buf);
  const names = valueNames(fields);
  const out = [];
  const added = [];
  for (const f of fields) {
    if (f.field !== 1) {
      out.push(f.bytes);
      continue;
    }
    const node = readNode(f.value);
    const rewritten = rewriteNode(node);
    if (!rewritten) {
      if (!UNCHANGED.has(node.opType)) throw new Error(`rewrite: ${node.opType} (${node.name}) is not checked for opset 11`);
      out.push(f.bytes);
      continue;
    }
    counts[node.opType] = (counts[node.opType] || 0) + 1;
    out.push(bytesField(1, rewritten.node));
    added.push(...rewritten.initializers);
  }
  for (const t of added) {
    const name = readFields(t).find((g) => g.field === 8).value.toString('utf8');
    if (names.has(name)) throw new Error(`rewrite: name ${name} is taken`);
    names.add(name);
    out.push(bytesField(5, t));
  }
  return Buffer.concat(out);
}

/** ModelProto: graph (7), opset_import (8: domain 1, version 2). */
export function toOpset11(model) {
  const counts = {};
  let bumped = false;
  const out = readFields(model).map((f) => {
    if (f.field === 7) return bytesField(7, rewriteGraph(f.value, counts));
    if (f.field !== 8) return f.bytes;
    const opset = readFields(f.value);
    const domain = opset.find((g) => g.field === 1)?.value.toString('utf8') || '';
    if (domain !== '' && domain !== 'ai.onnx') return f.bytes;
    const version = opset.find((g) => g.field === 2)?.value;
    if (version !== 9n) throw new Error(`rewrite: expected ONNX opset 9, found ${version}`);
    bumped = true;
    return bytesField(8, Buffer.concat([...opset.filter((g) => g.field !== 2).map((g) => g.bytes), varintField(2, 11)]));
  });
  if (!bumped) throw new Error('rewrite: no default-domain opset import');
  return { model: Buffer.concat(out), counts };
}

// NodeProto and AttributeProto (type 20: INT 2, INTS 7) for the new nodes.
const intAttr = (name, value) => Buffer.concat([stringField(1, name), varintField(3, value), varintField(20, 2)]);
const intsAttr = (name, values) => Buffer.concat([stringField(1, name), ...values.map((v) => varintField(8, v)), varintField(20, 7)]);
const newNode = (name, opType, inputs, outputs, attrs) =>
  Buffer.concat([
    ...inputs.map((i) => stringField(1, i)),
    ...outputs.map((o) => stringField(2, o)),
    stringField(3, name),
    stringField(4, opType),
    ...attrs.map((a) => bytesField(5, a)),
  ]);

/**
 * The model ending in each time step's best character (ArgMax, int64) and its
 * score (ReduceMax) over the softmax's last axis; the softmax, the only output
 * before, stays inside the graph. ArgMax picks the first of equal scores, as
 * the library's own decode does. (No cast to int32: the native WebGPU backend
 * runs that Cast on the CPU, which costs a wait for the GPU in every call.)
 */
export function withArgmax(model) {
  return Buffer.concat(readFields(model).map((f) => (f.field === 7 ? bytesField(7, argmaxGraph(f.value)) : f.bytes)));
}

function argmaxGraph(buf) {
  const fields = readFields(buf);
  const outputs = fields.filter((f) => f.field === 12);
  if (outputs.length !== 1) throw new Error(`rewrite: expected one model output, found ${outputs.length}`);
  // ValueInfoProto: name (1), type (2) -> TypeProto: tensor_type (1) -> elem_type (1), shape (2) -> dim (1).
  const info = readFields(outputs[0].value);
  const softmax = info.find((g) => g.field === 1).value.toString('utf8');
  const tensorType = readFields(readFields(info.find((g) => g.field === 2).value).find((g) => g.field === 1).value);
  const dims = readFields(tensorType.find((g) => g.field === 2).value).filter((g) => g.field === 1);
  if (dims.length !== 3) throw new Error(`rewrite: expected a [batch, steps, classes] output, found rank ${dims.length}`);
  // The new outputs keep the softmax's batch and steps dims as written.
  const valueInfo = (name, elemType) =>
    Buffer.concat([
      stringField(1, name),
      bytesField(2, bytesField(1, Buffer.concat([varintField(1, elemType), bytesField(2, Buffer.concat(dims.slice(0, 2).map((d) => d.bytes)))]))),
    ]);
  const names = valueNames(fields);
  for (const name of Object.values(ARGMAX_OUTPUTS)) {
    if (names.has(name)) throw new Error(`rewrite: name ${name} is taken`);
  }
  return Buffer.concat([
    ...fields.filter((f) => f.field !== 12).map((f) => f.bytes),
    bytesField(1, newNode('ocr_argmax', 'ArgMax', [softmax], [ARGMAX_OUTPUTS.chars], [intAttr('axis', 2), intAttr('keepdims', 0)])),
    bytesField(1, newNode('ocr_max', 'ReduceMax', [softmax], [ARGMAX_OUTPUTS.scores], [intsAttr('axes', [2]), intAttr('keepdims', 0)])),
    bytesField(12, valueInfo(ARGMAX_OUTPUTS.chars, INT64)),
    bytesField(12, valueInfo(ARGMAX_OUTPUTS.scores, FLOAT)),
  ]);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [from, to] = process.argv.slice(2);
  const { model, counts } = toOpset11(readFileSync(from));
  const argmax = process.argv.includes('--argmax');
  writeFileSync(to, argmax ? withArgmax(model) : model);
  console.log(`opset 9 -> 11: rewrote ${JSON.stringify(counts)}${argmax ? '; ends in argmax' : ''}; ${to}`);
}
