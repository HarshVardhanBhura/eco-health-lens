"""Converts the detection model and the argmax recognition model to fp16 for the
on-device OCR engine (make-models.mjs runs it).

Inputs and outputs stay float32 (keep_io_types), so the engine and the library
are unchanged: ONNX Runtime casts at the edges. WebGPU runs fp16 where the GPU
has shader-f16; without it the extension leaves label reading to the server.

Usage: python make-fp16.py <models dir>   (needs: pip install onnx onnxconverter-common)
Reads ch_PP-OCRv4_det_infer.onnx and ch_PP-OCRv4_rec_infer.argmax.onnx there and
writes the .fp16.onnx copy of each next to it.
"""
import sys
import warnings
from pathlib import Path

import onnx
from onnxconverter_common import float16

# Nodes that stay float32, by model. The detection head's first BatchNormalization
# has running variances of up to 9.8e7, far past fp16's 65,504: clamped, they make
# its output up to 39 times too large and detection finds the wrong boxes. The Conv
# before it stays float32 too: its output, the values with that variance, reaches
# 30,068 on label photos (nothing else in the model passes 3,500).
# The recognition model's two squeeze-and-excitation pools stay float32 too: with
# more than 4,032 outputs (rows x channels; batches of 9 rows and up for the
# 480-channel one), ONNX Runtime 1.30's WebGPU GlobalAveragePool sums in a way
# fp16 can't hold: up to 7.5% off, measured with a one-node model on an NVIDIA and
# an AMD GPU (the switch is ONNX Runtime's); below that, 0.2%.
KEEP_FLOAT32 = {
    'ch_PP-OCRv4_det_infer': ['p2o.Conv.61', 'p2o.BatchNormalization.1'],
    'ch_PP-OCRv4_rec_infer.argmax': ['p2o.GlobalAveragePool.0', 'p2o.GlobalAveragePool.2'],
}

# Weights under min_positive_val (below) round to 0 on purpose, and the converter
# warns about each one; a weight clamped at fp16's limit still gets its warning.
warnings.filterwarnings('ignore', message=r'the float32 number .* will be truncated to -?1e-30$')

models = Path(sys.argv[1])
for name, keep in KEEP_FLOAT32.items():
    source = models / f'{name}.onnx'
    target = models / f'{name}.fp16.onnx'
    model = onnx.load(source)
    kept = {node.name for node in model.graph.node if node.name in keep}
    missing = set(keep) - kept
    if missing:
        raise SystemExit(f'{name}: no nodes named {sorted(missing)}')
    # The weights are Constant nodes. The converter leaves an initializer that feeds
    # a float32 node in float32, but sends a Constant's output through fp16 and back
    # (9.8e7 comes back as infinity), so the Constants that feed only float32 nodes
    # become initializers.
    consumers = {}
    for node in model.graph.node:
        for i in node.input:
            consumers.setdefault(i, set()).add(node.name)
    moved = set()
    for node in list(model.graph.node):
        uses = consumers.get(node.output[0]) if node.op_type == 'Constant' else None
        if uses and uses <= kept:
            (tensor,) = [a.t for a in node.attribute if a.name == 'value']
            tensor.name = node.output[0]
            model.graph.initializer.append(tensor)
            model.graph.node.remove(node)
            moved.add(node.output[0])
    for info in list(model.graph.value_info):
        if info.name in moved:
            model.graph.value_info.remove(info)
    # The converter's defaults raise any weight under 1e-7 to +/-1e-7 and clamp
    # anything over 1e4; instead let tiny weights round to 0, as an fp16 cast
    # does, and clamp only at fp16's real limit.
    model = float16.convert_float_to_float16(
        model,
        keep_io_types=True,
        min_positive_val=1e-30,
        max_finite_val=65504.0,
        node_block_list=sorted(kept),
    )
    onnx.checker.check_model(model)
    onnx.save(model, target)
    print(f'{target.name}: {source.stat().st_size / 1048576:.1f} MB -> {target.stat().st_size / 1048576:.1f} MB, '
          f'{len(kept)} nodes float32')
