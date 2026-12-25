export function splitsPair(text: string, offset: number): boolean {
	const high = text.charCodeAt(offset - 1);
	const low = text.charCodeAt(offset);
	return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}

/** Slice by UTF-16 code units without leaving half a pair at the cut. */
export function safeTruncate(text: string, max: number): string {
	if (max <= 0) return "";
	return text.slice(0, splitsPair(text, max) ? max - 1 : max);
}
