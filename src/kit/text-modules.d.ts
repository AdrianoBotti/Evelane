// Markdown files imported `with { type: "text" }` (src/kit/embedded.ts): Bun
// gives their text, and `bun build --compile` embeds it in the binary.
declare module "*.md" {
  const text: string;
  export default text;
}
