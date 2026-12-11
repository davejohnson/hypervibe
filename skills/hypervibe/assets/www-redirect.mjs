// Register before routing, authentication and static files. Pass a fixed site name from app configuration.
export function wwwRedirect(root, { cloudFrontOrigin } = {}) {
  if (!/^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/.test(root)) throw new Error('Expected a bare DNS hostname');
  const source = 'www.' + root;
  return (req, res, next) => {
    const host = req.headers.host?.toLowerCase().replace(/:(80|443)$/, '');
    // The managed distribution replaces both headers. Neither header chooses the destination.
    const forwarded = cloudFrontOrigin && host === cloudFrontOrigin && req.headers['x-forwarded-host'] === source;
    if ((host !== source && !forwarded) || !req.url.startsWith('/')) return next();
    // Keep the authority fixed even for paths starting with two slashes.
    res.writeHead(308, { Location: 'https://' + root + req.url });
    res.end();
  };
}
