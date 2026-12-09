// A tax invoice, as it was issued (O-03, ADR-0013).
//
// Every figure on it is one the server computed and stored when the invoice was raised: the heads, the round-off and the
// total. This template formats nothing and adds nothing up. It carries what the invoice holds of CGST Rule 46's particulars:
// the supplier's name, address and GSTIN, the number and date, the recipient's name, address and GSTIN, the place of supply,
// a description, the taxable value, the rate, each head, the total in figures and in words, and a signature. What was
// received or is still due is not on it: those change after issue, and this is the document that was issued.
//
// Every value arrives through `sys.inputs` as a string, and is printed as a string: text placed in content is never parsed as
// markup, so no value can become code. `bindInputs` escaped each value for Typst markup before it was stored; `field` undoes
// that escaping, because here the values are printed, not evaluated.
//
// Change this file and bump TAX_INVOICE_TEMPLATE's version: an archived PDF names the version it was rendered with, and a
// test holds the two together.

#let field(key) = sys.inputs.at(key, default: "").replace(regex("\\\\(.)"), m => m.captures.at(0))

#set document(title: "Tax invoice " + field("number"))
#set page(
  paper: "a4",
  margin: (x: 18mm, top: 20mm, bottom: 22mm),
  footer: context {
    set text(size: 8pt, fill: luma(90))
    [Tax invoice #field("number") #h(1fr) Page #counter(page).display() of #counter(page).final().first()]
  },
)
#set text(font: "Libertinus Serif", size: 10pt, lang: "en")
#set table(stroke: 0.4pt + luma(170), inset: (x: 5pt, y: 4pt))

#grid(
  columns: (1fr, auto),
  align: (left + bottom, right + bottom),
  text(size: 18pt, weight: "bold")[Tax invoice],
  text(size: 12pt, weight: "bold", field("number")),
)
#v(2pt)
#line(length: 100%, stroke: 0.6pt)

// Marked where the invoice is not a clean one: rates no chartered accountant has verified, or cancelled after issue
#if field("provisional") != "" [
  #v(4pt)
  #block(stroke: 0.6pt, inset: 6pt, width: 100%)[*Draft: provisional rates.* #field("provisional")]
]
#if field("cancelled") != "" [
  #v(4pt)
  #block(stroke: 0.6pt, inset: 6pt, width: 100%)[*Cancelled.* #field("cancelled")]
]

// The parties: the supplier as the firm is registered, the recipient as the invoice was issued to them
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
  party([Supplier], field("supplier"), field("supplier_address"), field("supplier_gstin")),
  party([Billed to], field("recipient"), field("recipient_address"), field("recipient_gstin")),
)

#v(6pt)
#grid(
  columns: (auto, 1fr),
  column-gutter: 12pt,
  row-gutter: 5pt,
  text(fill: luma(90))[Invoice date], field("date"),
  text(fill: luma(90))[Place of supply], [State code #field("place_of_supply") · #field("supply")],
  text(fill: luma(90))[Project], field("project"),
)

#v(8pt)
#table(
  columns: (1fr, auto),
  align: (left, right),
  table.header([*Description*], [*Taxable value*]),
  field("description"), field("taxable"),
)

#v(4pt)
#align(right, grid(
  columns: (auto, auto),
  column-gutter: 16pt,
  row-gutter: 5pt,
  align: (left, right),
  [Taxable value], field("taxable"),
  [CGST at #field("cgst_rate")], field("cgst"),
  [SGST at #field("sgst_rate")], field("sgst"),
  [IGST at #field("igst_rate")], field("igst"),
  [Round-off], field("round_off"),
  text(weight: "bold")[Total], text(weight: "bold", field("total")),
))
#v(4pt)
#align(right)[#field("total_words")]

// Signed for the supplier: who signed it as issued, above the line, when one was recorded (N-17-DOC)
#v(18pt)
#align(right)[
  For #field("supplier")
  #v(24pt)
  #if field("supplier_signatory") != "" [#field("supplier_signatory") #linebreak()]
  Authorised signatory
]

#v(14pt)
#set text(size: 8.5pt, fill: luma(60))
Amounts in Indian rupees (INR).
