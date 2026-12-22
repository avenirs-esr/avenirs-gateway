# avenirs-gateway

API gateway of Avenirs-ESR ePortfolio: [Apache APISIX](https://apisix.apache.org/) in standalone
mode (no etcd, no Admin API), the single entry point of the platform on ports 80 and 443.

The CI publishes the image `ghcr.io/avenirs-esr/avenirs-gateway` (`develop`, git tags,
`sha-<commit>`; linux/amd64 and linux/arm64), with the configuration and the routes baked in.
[srv-dev](https://github.com/avenirs-esr/srv-dev) runs it (`services/apisix/docker-compose.yml`).

## Content

| Path | Role |
| --- | --- |
| `conf/config.yaml` | APISIX settings: standalone mode, ports, TLS |
| `conf/apisix.yaml` | Routes, upstreams and plugins, **generated** by `npm run routes`: do not edit |
| `plugins/*.lua` | Lua code inlined in the routes: session and signed security context (`access-control-session-v1`), mock of the former mode with fixed tokens (`access-control-mock`, enabled by `AVENIRS_APISIX_MOCK_ENABLED`), gateway headers, CAS redirections, merged OpenAPI specification |
| `certs/` | Self-signed certificate served on 443 |
| `scripts/generate-routes.mjs` | Routes generator |

## Routes

One route per endpoint documented in the OpenAPI specification of each service
(`/apim/...` former mode, `/apim/v1/...` session mode), plus the fronts, CAS and Swagger.
The permissions and roles granted by the mock come from `EPermission` / `ERole` of
avenirs-portfolio-common (`develop`, or `PORTFOLIO_COMMON_BRANCH`).

After a change in a plugin, in the generator or in the endpoints of a service:

```bash
npm run routes         # rewrites conf/apisix.yaml and conf/openapi-merged.json
npm run routes:check   # fails if one of them is not up to date
```

The generator reads the specifications on the running services, by default those of a local
srv-dev stack (`http://localhost:<port>/<service>/api-docs`); `SPEC_URL_API`,
`SPEC_URL_PLATFORM`, `SPEC_URL_BACK_OFFICE`, `SPEC_URL_INTEROPERABILITY`, `SPEC_URL_SECURITY`, `SPEC_URL_STATISTICS`
point elsewhere. Commit `conf/apisix.yaml` with the change: the pull request shows the routes
that change.

`conf/openapi-merged.json` is the merged specification of api, platform, back-office, interoperability and
statistics, served under `/api-specs/openapi-merged.json` (paths relative to `/apim/v1`). A path or
a component defined differently by two services stops the generation.

### On the servers

The deployment (`scripts/refresh_routes.sh` of avenirs-deployment) generates the routes again from
the specifications of the deployed services, with the generator of the image
(`/opt/avenirs-gateway`), and copies them into the running container: APISIX reloads them without
restarting. The committed files are the routes of the image: used on developer machines, and on a
server until the next generation. They still have to be updated with `npm run routes`.

### Platform and back-office

`avenirs-portfolio-platform` took over a part of the endpoints of the back-office (tools, terms of
use, website contents, configurations, files) and kept their paths, `/back-office/...`. A path
documented by both services is routed to platform.

## Runtime variables

| Variable | Use |
| --- | --- |
| `AVENIRS_PORTFOLIO_HMAC_SECRET` | Signature of the security context, shared with the services |
| `AVENIRS_APISIX_MOCK_ENABLED` | `true` enables the `/apim/...` routes with fixed tokens (developer machines only) |

## Try a change in srv-dev

```bash
docker build -t ghcr.io/avenirs-esr/avenirs-gateway:local .
```

Then `AVENIRS_GATEWAY_IMAGE_TAG=local` in the `.env` of srv-dev, and `docker compose up -d apisix`.
