/**
 * The rate analysis's five figures, by the label the form prints (`forms.tsx`). The action hands the parser the same words, so a
 * refusal names the box the person typed in ("Labour (B)"), never a name the screen does not show (D-16).
 */
export const FACTORS = {
  material: 'Material (A)',
  labour: 'Labour (B)',
  equipment: 'Tools and transport (C)',
  overhead: 'Site overhead (%)',
  margin: 'Target margin (%)',
} as const;
