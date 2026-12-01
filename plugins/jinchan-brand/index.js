/** Set the document title and blank tab icon before browser plugins load. */
export const inject = ['webServer'];

// An explicit transparent icon replaces cached light/dark whale favicons and
// prevents the browser from falling back to the upstream /favicon.ico.
const blankIcon = 'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%2232%22%20height%3D%2232%22%20viewBox%3D%220%200%2032%2032%22%3E%3C%2Fsvg%3E';

export function apply(ctx) {
  ctx.effect(() => ctx.webServer.tapIndex(html =>
    html
      .replace(/<title>[^<]*<\/title>/i, '<title>金蝉AI平台</title>')
      .replace(/<link\b[^>]*\brel=(["'])icon\1[^>]*>\s*/gi, '')
      .replace(/<\/head>/i, `<link rel="icon" type="image/svg+xml" sizes="any" href="${blankIcon}" data-jinchan-favicon />\n</head>`)));
}
