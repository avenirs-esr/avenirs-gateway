return function(conf, ctx)
  -- Merged OpenAPI specification, written by npm run routes next to apisix.yaml and copied
  -- into the image.
  local f = io.open("/usr/local/apisix/conf/openapi-merged.json", "r")
  if not f then
    return 404, { message = "openapi-merged.json missing from the image" }
  end
  local content = f:read("*a")
  f:close()
  ngx.header["Content-Type"] = "application/json"
  return 200, content
end
