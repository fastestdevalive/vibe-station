type LinkNavigateFn = (path: string) => void;

let linkNavigator: LinkNavigateFn | null = null;

export function setLinkNavigator(fn: LinkNavigateFn | null): void {
  linkNavigator = fn;
}

export function navigateTo(path: string): boolean {
  if (!linkNavigator) return false;
  linkNavigator(path);
  return true;
}
