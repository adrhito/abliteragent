// Where the sign-in form is for sites whose home page does not lead to it. Saved logins point here.
const PAGES = {
  'apple.com': 'https://account.apple.com/sign-in',
  'ebay.com': 'https://www.ebay.com/signin/',
  'walmart.com': 'https://www.walmart.com/account/login',
};
export const loginUrl = site => PAGES[String(site).toLowerCase().replace(/^www\./, '')] ?? `https://${site}`;
