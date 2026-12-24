declare module "mime-types" {
  /** The media type for a file name or extension; `false` when it is not known. */
  export function lookup(name: string): string | false;
}
