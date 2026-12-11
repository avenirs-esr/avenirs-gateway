return function(conf, ctx)
  -- Merged OpenAPI specification, written by the avenirs-openapi-merge container in the
  -- api-specs volume (served by Apache before).
  local f = io.open("/usr/local/apisix/api-specs/openapi-merged.json", "r")
  if not f then
    return 404, { message = "openapi-merged.json not generated yet" }
  end
  local content = f:read("*a")
  f:close()
  ngx.header["Content-Type"] = "application/json"
  return 200, content
end
