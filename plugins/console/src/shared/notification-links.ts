/** 通知链接: an address an outside service posts to; what arrives goes into one conversation and wakes its bot. */
export interface NotificationLinkView {
  readonly id: string;
  /** Who uses it, or what it is for. */
  readonly title: string;
  /** The conversation's storage key. */
  readonly conversation: string;
  /** The address without the site's origin. */
  readonly path: string;
}

export interface NotificationLinksResponse {
  readonly links: readonly NotificationLinkView[];
  /** The longest content one notification carries, in characters. */
  readonly maxCharacters: number;
}

export type NotificationLinkRequest =
  | { readonly action: "create"; readonly conversation: string; readonly title: string }
  | { readonly action: "remove"; readonly id: string };
