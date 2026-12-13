/**
 * Search form of a place name: decomposed, combining marks dropped, lower-cased, a few letters
 * without a decomposition folded by hand (Turkish dotless i, Nordic o, Polish l, German sharp s),
 * whitespace collapsed. "Kızılay Şubesi" and "kizilay subesi" share one form.
 */
export class NameNormalizer {
  /** @type {Record<string, string>} */
  static FOLD = { ı: 'i', ø: 'o', ł: 'l', đ: 'd', ß: 'ss', æ: 'ae', œ: 'oe', þ: 'th', ħ: 'h' };

  /** @param {string} text */
  static normalize(text) {
    return String(text)
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[ıøłđßæœþħ]/g, (c) => NameNormalizer.FOLD[c])
      .replace(/\s+/g, ' ')
      .trim();
  }
}
