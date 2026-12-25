// Small models sometimes get stuck saying the same thing over and over until they run out of room.
// Returns the text with the repeats removed, or null when it is not looping.
export function trimLoop(text) {
  const s = String(text ?? '');
  if (s.length < 400) return null;
  for (let unit = 8; unit <= 600 && unit * 4 <= s.length; unit++) {
    // Compare from a little before the end, since the last repeat is usually cut off mid-way.
    const tail = s.slice(-unit);
    let start = s.length - unit, copies = 1;
    while (start - unit >= 0 && s.slice(start - unit, start) === tail) { start -= unit; copies++; }
    // Divider lines and table rows repeat on purpose.
    if (copies >= 4 && copies * unit >= 300 && !/^[\W_]*$/.test(tail) && !tail.trimStart().startsWith('|')) return s.slice(0, start + unit).trim();
  }
  return null;
}
