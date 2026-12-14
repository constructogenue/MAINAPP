// A purchase order, as the order page shows it (later-list item 13, ADR-0013).
//
// Not a tax invoice, and it says so. Every figure on it is one the server has
// already computed and the order page already shows; this template formats
// nothing and adds nothing up.
//
// Every value arrives through `sys.inputs` as a string, and is printed as a
// string: text placed in content is never parsed as markup, so no value can
// become code. `bindInputs` escaped each value for Typst markup before it was
// stored; `field` undoes that escaping, because here the values are printed, not
// evaluated.
//
// Change this file and bump PURCHASE_ORDER_TEMPLATE's version: an archived PDF
// names the version it was rendered with, and a test holds the two together.

#let field(key) = sys.inputs.at(key, default: "").replace(regex("\\\\(.)"), m => m.captures.at(0))
#let lines = int(sys.inputs.at("line_count", default: "0"))

#set document(title: "Purchase order " + field("number"))
#set page(
  paper: "a4",
  margin: (x: 18mm, top: 20mm, bottom: 22mm),
  footer: context {
    set text(size: 8pt, fill: luma(90))
    [Purchase order #field("number") #if field("issue_note") != "" [ · #field("issue_note")] #h(1fr) Page #counter(page).display() of #counter(page).final().first()]
  },
)
#set text(font: "Libertinus Serif", size: 10pt, lang: "en")
#set table(stroke: 0.4pt + luma(170), inset: (x: 5pt, y: 4pt))

#grid(
  columns: (auto, 1fr, auto),
  column-gutter: 10pt,
  align: (left + center, left + bottom, right + bottom),
  stack(dir: ltr, spacing: 3pt, rect(width: 3pt, height: 26pt, fill: rgb("#292820")), rect(width: 3pt, height: 26pt, fill: rgb("#B99C6C"))),
  [
    #text(size: 11pt, weight: "bold")[THE PARALLEL SPACE PRIVATE LIMITED] \
    #text(size: 8pt, fill: luma(80))[G-04, Ground Floor, Plot No-41, Block-B, Sector-63, Noida - 201301] \
    #text(size: 8pt, fill: luma(80))[Phone: +91 8368239112 · Email: business\@theparallelspace.in · Web: https://theparallelspace.in · CIN: U74102UW2026PTC262271]
  ],
  [
    #text(size: 16pt, weight: "bold")[Purchase order] \
    #text(size: 11pt, weight: "bold", field("number"))
  ],
)
// an order that is not approved is not for issue, and says so where it cannot be missed (O-02)
#if field("issue_note") != "" [
  #v(4pt)
  #align(center, text(size: 14pt, weight: "bold", field("issue_note")))
]
#v(2pt)
#line(length: 100%, stroke: 0.6pt)

// The parties: the buyer as the firm is registered, the vendor as its record holds it (O-01)
#let party(label, name, address, gstin) = [
  #text(fill: luma(90), label) \
  #text(weight: "bold", name) \
  #if address != "" [#address #linebreak()]
  #if gstin != "" [GSTIN #gstin]
]
#v(6pt)
#grid(
  columns: (1fr, 1fr),
  column-gutter: 16pt,
  party([Buyer], field("buyer"), field("buyer_address"), field("buyer_gstin")),
  party(field("term_vendor"), field("vendor"), field("vendor_address"), field("vendor_gstin")),
)

#v(6pt)
#grid(
  columns: (auto, 1fr),
  column-gutter: 12pt,
  row-gutter: 5pt,
  text(fill: luma(90))[Date], field("date"),
  text(fill: luma(90))[State], field("state"),
  text(fill: luma(90))[Project], field("project"),
)

#v(8pt)
#table(
  columns: (auto, 1fr, auto, auto, auto, auto, auto),
  align: (right, left, left, right, right, right, right),
  table.header(
    [*\#*], [*Description*], [*HSN/SAC*], [*Quantity*], [*Rate*], [*Amount*], [*GST*],
  ),
  ..range(1, lines + 1).map(i => {
    let f(name) = field("l" + str(i) + "_" + name)
    (str(i), f("desc"), f("hsn"), f("qty"), f("rate"), f("amount"), f("gst"))
  }).flatten(),
)

#v(4pt)
#align(right, grid(
  columns: (auto, auto),
  column-gutter: 16pt,
  row-gutter: 5pt,
  align: (left, right),
  [Before GST], field("taxable"),
  [GST], field("gst"),
  text(weight: "bold")[Total], text(weight: "bold", field("gross")),
))

// The terms the order is placed on: the rates' basis, the retention held under it, and the firm's own words
#let terms = ([Rates are before GST; each line's GST is shown beside it.],)
#let terms = if field("retention") != "" { terms + ([Retention of #field("retention") is held under this order.],) } else { terms }
#let terms = if field("terms") != "" { terms + ([#field("terms")],) } else { terms }
#v(10pt)
#text(weight: "bold")[Terms]
#list(..terms)

// Signed for the buyer: the signatory the firm names, above the line, when it names one (N-17-DOC)
#v(16pt)
#align(right)[
  For #field("buyer")
  #v(24pt)
  #if field("buyer_signatory") != "" [#field("buyer_signatory") #linebreak()]
  Authorised signatory
]

#v(14pt)
#set text(size: 8.5pt, fill: luma(60))
Amounts in Indian rupees (INR). This is a purchase order, not a tax invoice.
