// Site configuration. Loaded before app.js.
//
// mapillaryToken: a Mapillary *client* token (starts with "MLY|"). When set, visitors
// skip the token prompt and imagery loads straight away. Visitors can still enter
// their own token with the "Token" button; theirs takes priority.
//
// Note: anything in this file is public. Every visitor's browser downloads it, so
// anyone can read the token. Mapillary client tokens are meant for browser apps,
// but someone could copy yours and use up its rate limit. Create a separate
// Mapillary app just for this site so you can revoke it on its own.
window.APP_CONFIG = {
  mapillaryToken: 'MLY|30091845867088013|115d761f384736b7a670d345d094e175',
};
