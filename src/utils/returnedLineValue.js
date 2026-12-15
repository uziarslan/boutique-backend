const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

// Allocate the original discounted value cumulatively across partial returns.
export const returnedLineValue = (item, already, quantity) => {
  const qty = Math.max(1, Number(item.qty || 1));
  const portion = (amount) => round2(round2(amount * (already + quantity) / qty) - round2(amount * already / qty));
  const net = portion(Number(item.lineTotal || 0));
  const tax = portion(Number(item.taxAmount || 0));
  return { net, tax, gross: round2(net + tax) };
};
