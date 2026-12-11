return function(conf, ctx)
  -- Global rule, header_filter phase (formerly the ProxyPassReverse of the Apache front):
  -- redirects to the CAS of dev.avenirs-esr.fr (default public URL of security) or to the
  -- CAS container stay on the CAS of this server.
  local location = ngx.header["Location"]
  if type(location) ~= "string" then
    return
  end
  local path = location:match("^https?://dev%.avenirs%-esr%.fr(/cas/.*)$")
    or location:match("^https://avenirs%-cas:8443(/cas/.*)$")
    or location:match("^https://avenirs%-cas(/cas/.*)$")
  if path then
    ngx.header["Location"] = ctx.var.scheme .. "://" .. ctx.var.http_host .. path
  end
end
