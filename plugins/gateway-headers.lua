return function(conf, ctx)
  -- Global rule, run before the plugins of each route (formerly done by the Apache front):
  -- a client never sends its own signed security context, and the services see the
  -- public host with the https scheme of the servers.
  local core = require("apisix.core")
  core.request.set_header(ctx, "X-Signed-Context", nil)
  core.request.set_header(ctx, "X-Context-Signature", nil)
  core.request.set_header(ctx, "X-Context-Kid", nil)
  core.request.set_header(ctx, "X-Forwarded-Host", ctx.var.http_host)
  core.request.set_header(ctx, "X-Forwarded-Proto", "https")
  core.request.set_header(ctx, "X-Forwarded-Port", "443")
end
