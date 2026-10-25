# Privacy Policy — EcoHealth Lens

**Last updated:** October 25, 2026

EcoHealth Lens ("the Extension") is a browser extension that displays informational
health and environmental ("eco") scores for products on Amazon India — on product
pages and on search and category result pages. This policy explains what data the
Extension handles and how.

## What the Extension does

**Product pages.** When you view a product page on `https://www.amazon.in`, the
Extension reads publicly visible product information from that page — such as the
product title, brand, category, ingredient list, nutrition text, any barcode listed
on the page, and the product's images — and sends it to our backend service so it
can be analyzed and matched against public databases (for example, Open Food
Facts). For packaged food, the Extension may download the product's gallery images
from Amazon's image servers and send them to our backend so the pack label
(nutrition table, ingredients, barcode) can be read. Where your device's graphics
hardware supports it, the Extension reads the pack label on your device first and
sends the text it read along with the images, which the backend still uses to read
barcodes. The backend returns a health
score, nutrition breakdown, ingredient highlights, and an eco-impact estimate, which
the Extension shows next to the product and in the browser side panel.

**Search and category result pages.** The Extension shows a score on each product
listed. To do this, it sends the title (and brand, where shown) of each listed
product to our backend, which looks it up in its copy of Open Food Facts. For a
product not found there, when it comes near the visible part of the page, the
Extension loads that product's Amazon page in the background — the same
request your browser makes when you open the product, from your browser — and
reads the same public product information described above (it does not download
the product's images for this). It does not open tabs, click anything, or read
anything about your account such as orders, addresses, or your cart.

**Feedback.** If you choose to send feedback from the side panel, the Extension
sends what you write and the topic you pick to our backend, together with the
Extension's version and — unless you untick that option — the product shown (its
Amazon product ID, title and the scores the Extension showed). Our backend files it
as an issue in the developer's private GitHub repository. Nothing is sent until you
press Send.

## Data we process

- **Website content (Amazon product data):** product title, brand, category,
  ingredients, materials, nutrition text, listed barcode, product image addresses
  and identifiers, and — on product pages — product images, for the products on
  Amazon pages you view. This is sent to our backend solely to generate the
  product analysis.
- **Feedback you choose to send:** your message, its topic, the Extension's version,
  and optionally the product and scores shown, as described above. It is used only
  to fix problems and improve the Extension. Please don't include personal details
  in it.

We do **not** collect or process:

- Personally identifiable information (name, email, address, age, ID numbers)
- Health information about you
- Financial or payment information
- Authentication information (passwords, credentials, PINs)
- Personal communications (emails, texts, chat messages)
- Precise location
- Your browsing history
- Keystrokes, mouse movement, or other user-activity tracking

## How data is used

Product information is used **only** to produce the product analysis described
above. Results are cached (on your device and on our backend) so the same product
does not need to be re-analyzed repeatedly, which improves speed.

To make scores on result pages more accurate for everyone, our backend may read a
product's pack label from that product's public images, which it downloads itself
from Amazon's image servers, and reuse that result for all users who see the same
product. These shared results contain product information only — never anything
about you or the person whose visit prompted the read.

## Data sharing

We do **not** sell or transfer your data to third parties. To generate scores,
product barcodes may be sent to public data sources such as the Open Food Facts
API. Our backend also keeps a local copy of Open Food Facts' public product data
(© Open Food Facts contributors, Open Database License), which the Extension credits
wherever that data is shown. Feedback you send is stored as an issue on GitHub
(GitHub, Inc.), which hosts the developer's private repository. We do not use your
data for advertising, creditworthiness, or lending purposes.

## Data storage and retention

- **On your device:** the Extension stores analysis results in your browser using
  Chrome's storage — product-page results for up to 7 days and result-page scores
  for up to 3 days, with a cap on how many are kept — plus interface preferences.
  Information about an open tab is removed when the tab is closed.
- **On our backend:** analysis results are cached for up to 7 days, and shared
  pack-label results for up to 30 days. They are keyed by product data, not by
  user. We do not maintain user accounts and do not store information that
  identifies you personally. Like most web services, our hosting provider may
  record basic request details (such as IP address) in its operational logs.
  To limit abuse, the backend briefly keeps the network address a feedback
  message came from, in memory only, for up to an hour, and a fingerprint of the
  message for a day so the same message isn't filed twice.
- **On GitHub:** feedback you send is kept as an issue until the developer deletes
  it.

## Where the Extension runs

The Extension runs only on Amazon India pages (`amazon.in`). It communicates only
with Amazon (pages and product images) and our own backend service; our backend
communicates with Amazon's image servers and Open Food Facts, and with GitHub for
feedback you send.

## Disclaimer

All scores and information provided by the Extension are **informational only**,
are not medical advice, and are not affiliated with or endorsed by Amazon.

## Changes to this policy

We may update this policy from time to time. Updates will be reflected by the
"Last updated" date above.

## Contact

For questions about this policy or the Extension, contact:

**[REPLACE WITH YOUR EMAIL]**
