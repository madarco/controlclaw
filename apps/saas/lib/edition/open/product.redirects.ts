/** No product pages, so no redirects to them, in a build without `app/(product)`. */
export function productRedirects(): Array<{ source: string; destination: string; permanent: boolean }> {
  return [];
}
