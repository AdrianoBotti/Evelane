// The default colors offered for columns and tags. A color is data: the server
// stores the hex value on the column or tag, and the client paints it as it is,
// in both themes. So every color here must read in both themes:
// src/design.test.ts checks it against the stylesheet's tokens.

export const PALETTE = {
  neutral: "#768097",
  blue: "#427ced",
  green: "#34915d",
  amber: "#b07321",
  purple: "#a163da",
  pink: "#d347b2",
  red: "#dd4f4f",
  teal: "#308d8a",
  olive: "#977d3b",
};

// Tags get the colored ones; the order is part of how a new tag picks its color.
export const TAG_PALETTE = [
  PALETTE.blue,
  PALETTE.green,
  PALETTE.amber,
  PALETTE.purple,
  PALETTE.pink,
  PALETTE.red,
  PALETTE.teal,
  PALETTE.olive,
];

// Columns also get the neutral one, first, for columns like a backlog.
export const COLUMN_PALETTE = [PALETTE.neutral, ...TAG_PALETTE];
