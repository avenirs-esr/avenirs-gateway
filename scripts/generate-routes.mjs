#!/usr/bin/env node
// Génère conf/apisix.yaml, la configuration d'APISIX en mode standalone.
//
//   npm run routes                   régénère le fichier (stack démarrée : les specs
//                                    OpenAPI sont lues sur les services)
//   npm run routes:check             échoue si le fichier committé n'est pas à jour
//
// Au déploiement (avenirs-deployment), le générateur embarqué dans l'image est lancé avec :
//   SPEC_DIR     dossier des specs déjà lues (<service>.json), au lieu des services
//   ROUTES_DIR   dossier où écrire apisix.yaml et openapi-merged.json, au lieu de conf/
//
// Une route par endpoint documenté dans l'OpenAPI de chaque service, comme le faisait
// apisix-init au démarrage, mais écrite une fois, relue en PR et rechargée à chaud :
//   /apim/<chemin>     ancien mode, plugin access-control-mock
//   /apim/v1/<chemin>  plugin access-control-session-v1 (cookie de session + contexte signé)
//   OPTIONS            préflight CORS, une route par service
// plus les routes reprises d'Apache (fronts, CAS, swagger) et la spec fusionnée.
//
// Écrit aussi conf/openapi-merged.json, la spec fusionnée des services api, platform, back-office,
// interoperability et statistics, servie sous /api-specs/openapi-merged.json.
//
// Sources : plugins/*.lua, certs/, et les énumérations
// EPermission/ERole d'avenirs-portfolio-common (permissions et rôles du mock).

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APISIX_DIR = ROOT;
const ROUTES_DIR = process.env.ROUTES_DIR ? resolve(process.env.ROUTES_DIR) : join(APISIX_DIR, 'conf');
const OUTPUT = join(ROUTES_DIR, 'apisix.yaml');
const MERGED_SPEC = join(ROUTES_DIR, 'openapi-merged.json');
// Services de la spec fusionnée, dans cet ordre (security n'en fait pas partie).
const MERGED_SERVICES = ['api', 'platform', 'back-office', 'interoperability', 'statistics'];
const specs = new Map();
const read = (path) => readFileSync(join(APISIX_DIR, path), 'utf8');

// Ordre conservé d'apisix-init : à chemin et priorité égaux, la première route gagne.
const SERVICES = [
  { name: 'api', port: 10001, context: 'avenirs-portfolio-api', upstream: 'avenirs-portfolio-api:10000' },
  // Took over a part of the endpoints of the back-office, under the same paths: listed before it, so
  // that it serves them even when the deployed back-office still documents them.
  { name: 'platform', port: 10012, context: 'avenirs-portfolio-platform', upstream: 'avenirs-portfolio-platform:10040' },
  { name: 'back-office', port: 10008, context: 'avenirs-portfolio-back-office', upstream: 'avenirs-portfolio-back-office:10010' },
  { name: 'interoperability', port: 10009, context: 'avenirs-portfolio-interoperability', upstream: 'avenirs-portfolio-interoperability:10020' },
  // Routes aussi exposées sous /security/... (/apim/security, /apim/v1/security).
  { name: 'security', port: 10003, context: 'avenirs-portfolio-security', upstream: 'avenirs-portfolio-security:12000', prefixed: true },
  { name: 'statistics', port: 10010, context: 'avenirs-portfolio-statistics', upstream: 'avenirs-portfolio-statistics:10030' },
];

// Connexion CAS : accessible sans session.
const PUBLIC_AUTH = /(^|\/)auth\/(login|callback|logout)$/;

const ORIGINS = 'http://localhost:5173,http://localhost:5174,http://localhost:4173,'
  + 'https://dev.avenirs-esr.fr,https://qualif.avenirs-esr.fr,https://recette.avenirs-esr.fr,https://preprod.avenirs-esr.fr';
const cors = (allowHeaders) => ({
  allow_credential: true,
  allow_headers: allowHeaders,
  allow_methods: 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
  allow_origins: ORIGINS,
  expose_headers: 'Content-Disposition',
  max_age: 3600,
});
const lua = (code, phase = 'rewrite') => ({ 'serverless-pre-function': { phase, functions: [code] } });
const rewrite = (from, to = '$1') => ({ 'proxy-rewrite': { regex_uri: [from, to] } });

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

// Permissions et rôles accordés par le mock, lus dans avenirs-portfolio-common.
async function mockGrants() {
  const branch = process.env.PORTFOLIO_COMMON_BRANCH || 'develop';
  const base = process.env.PORTFOLIO_COMMON_ENUMS_URL
    || `https://raw.githubusercontent.com/avenirs-esr/avenirs-portfolio-common/${branch}/src/main/java/fr/avenirsesr/portfolio/common/security/accesscontrol/domain/model/enums`;
  const permissions = await fetchText(`${base}/EPermission.java`);
  const roles = await fetchText(`${base}/ERole.java`);
  const authorities = [...new Set(permissions.match(/"[a-z][a-z0-9-]*(:[a-z0-9-]+)+"/g).map((v) => v.slice(1, -1)))].sort();
  const roleNames = [...new Set([...roles.matchAll(/^\s*(ROLE_[A-Z0-9_]+)\(/gm)].map((m) => m[1]))].sort();
  if (!authorities.length || !roleNames.length) throw new Error(`EPermission/ERole introuvables dans ${base}`);
  const list = (values) => values.map((v) => `"${v}"`).join(', ');
  return { authorities: list(authorities), roles: list(roleNames) };
}

async function readSpec(service) {
  if (process.env.SPEC_DIR) return readFileSync(join(process.env.SPEC_DIR, `${service.name}.json`), 'utf8');
  const url = process.env[`SPEC_URL_${service.name.toUpperCase().replace(/-/g, '_')}`]
    || `http://localhost:${service.port}/${service.context}/api-docs`;
  return fetchText(url);
}

// A path served by platform is no longer a path of the back-office.
function removeTakenOverPaths(backOffice, platform) {
  for (const path of Object.keys(platform.paths || {})) {
    if (path.startsWith('/back-office/')) delete backOffice.paths?.[path];
  }
}

// Endpoints documentés d'un service : chemin (paramètres remplacés par *) et méthodes.
async function endpoints(service) {
  const spec = JSON.parse(await readSpec(service));
  if (service.name === 'back-office') removeTakenOverPaths(spec, specs.get('platform'));
  specs.set(service.name, spec);
  const byUri = new Map();
  for (const [path, operations] of Object.entries(spec.paths || {})) {
    const uri = path.replace(/\{[^}]+\}/g, '*');
    for (const [method, operation] of Object.entries(operations)) {
      if (!operation || !operation.operationId) continue;
      if (!byUri.has(uri)) byUri.set(uri, new Set());
      byUri.get(uri).add(method.toUpperCase());
    }
  }
  // Une spec vide supprimerait toutes les routes du service.
  if (!byUri.size) throw new Error(`${service.name}: no endpoint in its OpenAPI specification`);
  return [...byUri.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([uri, methods]) => ({ uri, methods: [...methods].sort() }));
}

const routeId = (service, kind, uri) =>
  `${service}-${kind}-${createHash('sha1').update(uri).digest('hex').slice(0, 10)}`;

function serviceRoutes(service, eps) {
  const routes = [];
  const optionsUris = [];
  const add = (kind, uri, methods, priority, pluginConfig, plugins) => {
    routes.push({
      id: routeId(service.name, kind, uri),
      name: `${service.name} ${kind} ${uri}`.slice(0, 100),
      uri,
      methods,
      priority,
      ...(pluginConfig && { plugin_config_id: pluginConfig }),
      plugins,
      upstream_id: service.name,
    });
    optionsUris.push(uri);
  };
  for (const { uri, methods } of eps) {
    const session = PUBLIC_AUTH.test(uri) ? undefined : 'access-control-session-v1';
    add('legacy', `/apim${uri}`, methods, 1, 'access-control-mock', rewrite('^/apim(/.*)'));
    add('v1', `/apim/v1${uri}`, methods, 10, session, rewrite('^/apim/v1(/.*)'));
    if (service.prefixed) {
      add('legacy-prefixed', `/apim/security${uri}`, methods, 10, 'access-control-mock', rewrite('^/apim/security(/.*)'));
      add('v1-prefixed', `/apim/v1/security${uri}`, methods, 10, session, rewrite('^/apim/v1/security(/.*)'));
    }
  }
  routes.push({
    id: `${service.name}-options`,
    name: `${service.name} CORS preflight`,
    uris: [...new Set(optionsUris)],
    methods: ['OPTIONS'],
    priority: 1000,
    plugin_config_id: 'cors-only',
    upstream_id: service.name,
  });
  return routes;
}

// Routes reprises d'Apache et documentation.
function staticRoutes() {
  const docs = (name, context) => ({
    id: `${name}-api-docs`,
    uri: `/apim/${context}/api-docs`,
    methods: ['GET', 'OPTIONS'],
    plugins: rewrite('^/apim(/.*)'),
    upstream_id: name,
  });
  return [
    docs('api', 'avenirs-portfolio-api'),
    docs('platform', 'avenirs-portfolio-platform'),
    docs('back-office', 'avenirs-portfolio-back-office'),
    {
      id: 'merged-api-specs',
      uris: ['/api-specs/openapi-merged.json', '/apim/api-specs/openapi-merged.json'],
      methods: ['GET', 'HEAD'],
      plugins: lua(read('plugins/serve-merged-specs.lua'), 'access'),
      upstream_id: 'api',
    },
    // Swagger et accès direct par le chemin de contexte des services.
    { id: 'api-context', uris: ['/avenirs-portfolio-api', '/avenirs-portfolio-api/*'], upstream_id: 'api' },
    { id: 'security-context', uris: ['/avenirs-portfolio-security', '/avenirs-portfolio-security/*'], upstream_id: 'security' },
    // Fronts : /cofolio et /back-office complétés d'un / comme le faisait Apache.
    { id: 'cofolio-client', uris: ['/cofolio', '/cofolio/*'], plugins: rewrite('^/cofolio$', '/cofolio/'), upstream_id: 'cofolio-client' },
    { id: 'cofolio-backoffice-client', uris: ['/back-office', '/back-office/*'], plugins: rewrite('^/back-office$', '/back-office/'), upstream_id: 'cofolio-backoffice-client' },
    { id: 'cas', uri: '/cas/*', upstream_id: 'cas' },
    // The former Apache home page only listed tools that are gone: go to the front.
    { id: 'home', uri: '/', plugins: { redirect: { uri: '/cofolio/', ret_code: 302 } } },
  ];
}

function upstreams() {
  const node = (id, host, extra = {}) => ({ id, type: 'roundrobin', nodes: { [host]: 1 }, ...extra });
  return [
    ...SERVICES.map((s) => node(s.name, s.upstream)),
    node('cofolio-client', 'avenirs-cofolio-client:80'),
    node('cofolio-backoffice-client', 'avenirs-cofolio-backoffice-client:80'),
    node('cas', 'avenirs-cas:8443', { scheme: 'https' }),
  ];
}

// YAML minimal : objets en blocs, chaînes en JSON (valide en YAML), code Lua en bloc littéral.
function toYaml(value, indent = '') {
  const scalar = (v) => (typeof v === 'string' ? JSON.stringify(v) : String(v));
  const multiline = (v) => typeof v === 'string' && v.includes('\n');
  const literal = (v, childIndent) => v.replace(/\n+$/, '').split('\n').map((l) => (l ? `${childIndent}${l}` : ''));
  const isScalarList = (v) => Array.isArray(v) && v.every((x) => typeof x !== 'object' && !multiline(x));
  const lines = [];
  const entry = (prefix, v, childIndent) => {
    if (multiline(v)) {
      lines.push(`${prefix}|-`, ...literal(v, childIndent));
    } else if (isScalarList(v)) {
      lines.push(`${prefix}[${v.map(scalar).join(', ')}]`);
    } else if (typeof v === 'object' && v !== null) {
      lines.push(prefix.trimEnd());
      lines.push(toYaml(v, childIndent));
    } else {
      lines.push(`${prefix}${scalar(v)}`);
    }
  };
  if (Array.isArray(value)) {
    for (const item of value) {
      if (multiline(item)) {
        lines.push(`${indent}- |-`, ...literal(item, `${indent}  `));
        continue;
      }
      const [first, ...rest] = toYaml(item, `${indent}  `).split('\n');
      lines.push(`${indent}- ${first.trimStart()}`, ...rest);
    }
  } else {
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      const key = /^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k);
      entry(`${indent}${key}: `, v, `${indent}  `);
    }
  }
  return lines.join('\n');
}

// Spec fusionnée : chemins et composants des services, sans les endpoints techniques, servis
// sous /apim/v1. Un operationId déjà pris reçoit un suffixe (upload1), comme le faisait
// openapi-merge-cli ; un chemin ou un composant défini différemment par deux services arrête
// la génération.
function mergedSpec() {
  const [first] = MERGED_SERVICES.map((name) => specs.get(name));
  const merged = {
    openapi: first.openapi,
    info: { title: 'Avenirs Portfolio API', version: first.info?.version ?? '' },
    servers: [{ url: '/apim/v1', description: 'Gateway, session mode' }],
    paths: {},
    components: {},
  };
  const operationIds = new Set();
  const uniqueId = (id) => {
    let unique = id;
    for (let n = 1; operationIds.has(unique); n++) unique = `${id}${n}`;
    operationIds.add(unique);
    return unique;
  };
  for (const name of MERGED_SERVICES) {
    const spec = specs.get(name);
    for (const [path, item] of Object.entries(spec.paths || {})) {
      if (path.startsWith('/health') || path.startsWith('/actuator')) continue;
      if (merged.paths[path]) throw new Error(`openapi-merged: path ${path} defined twice (${name})`);
      merged.paths[path] = Object.fromEntries(Object.entries(item).map(([method, operation]) =>
        [method, operation?.operationId ? { ...operation, operationId: uniqueId(operation.operationId) } : operation]));
    }
    for (const [section, items] of Object.entries(spec.components || {})) {
      merged.components[section] ??= {};
      for (const [key, value] of Object.entries(items)) {
        const current = merged.components[section][key];
        if (current && JSON.stringify(current) !== JSON.stringify(value)) {
          throw new Error(`openapi-merged: components.${section}.${key} differs between services (${name})`);
        }
        merged.components[section][key] = value;
      }
    }
  }
  return `${JSON.stringify(merged, null, 2)}\n`;
}

async function generate() {
  const grants = await mockGrants();
  const mock = read('plugins/access-control-mock.lua')
    .replace('__MOCK_AUTHORITIES__', grants.authorities)
    .replace('__MOCK_ROLES__', grants.roles);
  const routes = [];
  for (const service of SERVICES) routes.push(...serviceRoutes(service, await endpoints(service)));
  routes.push(...staticRoutes());

  const config = {
    global_rules: [{
      id: 'gateway',
      plugins: {
        ...lua(read('plugins/gateway-headers.lua')),
        'serverless-post-function': { phase: 'header_filter', functions: [read('plugins/cas-location-rewrite.lua')] },
      },
    }],
    plugin_configs: [
      { id: 'cors-only', desc: 'CORS preflight', plugins: { cors: cors('Authorization,Content-Type,Accept,Origin,X-Requested-With,x-authorization,x-signed-context,x-context-signature,x-context-kid,X-Avenirs-Apim-Version') } },
      { id: 'access-control-mock', desc: 'Former mode: fixed tokens, every permission granted', plugins: { cors: cors('Authorization,Content-Type,Accept,Origin,X-Requested-With,x-authorization,x-signed-context'), ...lua(mock) } },
      { id: 'access-control-session-v1', desc: 'Spring session cookie and signed security context', plugins: { cors: cors('Authorization,Content-Type,Accept,Origin,X-Requested-With,x-authorization'), ...lua(read('plugins/access-control-session-v1.lua')) } },
    ],
    upstreams: upstreams(),
    routes,
    ssls: [{ id: 'gateway', snis: ['localhost', 'avenirs-apisix'], cert: read('certs/gateway.crt'), key: read('certs/gateway.key') }],
  };
  const header = '# Generated by `npm run routes` (scripts/generate-routes.mjs): do not edit,\n'
    + '# change the generator or plugins/ instead.\n';
  return `${header}${toYaml(config)}\n#END\n`;
}

const outputs = [[OUTPUT, await generate()], [MERGED_SPEC, mergedSpec()]];
const name = (file) => (process.env.ROUTES_DIR ? file : file.slice(APISIX_DIR.length + 1));
if (process.argv.includes('--check')) {
  let stale = false;
  for (const [file, content] of outputs) {
    let current = '';
    try { current = readFileSync(file, 'utf8'); } catch { /* absent */ }
    if (current !== content) {
      console.error(`${name(file)} is not up to date: run npm run routes`);
      stale = true;
    }
  }
  if (stale) process.exit(1);
  console.log('conf/apisix.yaml and conf/openapi-merged.json are up to date');
} else {
  for (const [file, content] of outputs) {
    writeFileSync(file, content);
    console.log(`${name(file)} written (${content.split('\n').length} lines)`);
  }
}
