// Natural order, so that "trial2" sorts before "trial10". The locale is fixed
// so that everyone who opens a link sees the same order and colors.
const naturalCollator = new Intl.Collator("en", { numeric: true });

const isMissing = (value: string) =>
  value.trim() === "" || value.toLowerCase() === "nan";

// Sort the values of a group-by column, which are held as strings, by what they
// stand for: a column of numbers numerically, any other column in natural
// order, and missing values last either way. Returns a new array.
export const sortGroupValues = (values: string[]): string[] => {
  // The natural collator alone will not do for numbers: it compares the digits
  // after the decimal point as a whole number, which puts 0.5 before 0.25.
  const numeric = values.every((v) => isMissing(v) || !isNaN(Number(v)));
  return [...values].sort((a, b) => {
    if (isMissing(a) !== isMissing(b)) return isMissing(a) ? 1 : -1;
    if (numeric && !isMissing(a)) {
      const x = Number(a);
      const y = Number(b);
      if (x !== y) return x < y ? -1 : 1;
    }
    return naturalCollator.compare(a, b);
  });
};
