// Natural order, so that "trial2" sorts before "trial10". The locale is fixed
// so that everyone who opens a link sees the same order and colors.
const naturalCollator = new Intl.Collator("en", { numeric: true });

const isMissing = (value: string) =>
  value.trim() === "" || value.toLowerCase() === "nan";

// Sort the values of a group-by column, which are held as strings: values that
// start with a number first, by that number, then text in natural order, then
// missing values. Returns a new array.
export const sortGroupValues = (values: string[]): string[] => {
  const rank = (v: string) => (isMissing(v) ? 2 : isNaN(parseFloat(v)) ? 1 : 0);
  return [...values].sort((a, b) => {
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    // The natural collator alone will not do for numbers: it compares the digits
    // after the decimal point as a whole number, which puts 0.5 before 0.25.
    const x = parseFloat(a);
    const y = parseFloat(b);
    if (rank(a) === 0 && x !== y) return x < y ? -1 : 1;
    return naturalCollator.compare(a, b);
  });
};
