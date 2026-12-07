// Text matching shared by the server (card search) and the client (search box):
// case and accents are ignored, so "elan" finds "Élan". SQLite's lower() only
// folds ASCII, hence JavaScript.

export function foldText(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}
