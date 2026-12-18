import { execFile as nodeExecFile } from 'node:child_process';
import os from 'node:os';
import { buildProxyEnvForUrl } from '../request-proxy.js';

// Keyless web search through the WebRouter CLI (https://github.com/Nimbleway/webrouter), run with uvx.
// The child process gets only the environment variables below, so no API key from Luker's environment reaches it.
export const WEBROUTER_PACKAGE = 'webrouter>=0.19,<0.20';
const MAX_QUERY_CHARS = 2000;
const TIMEOUT_MS = 30_000;
// WebRouter reaches several search hosts, so the proxy is resolved for a generic HTTPS URL.
const PROXY_PROBE_URL = 'https://example.com';
const ENV_ALLOWLIST = [
    'PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'SYSTEMROOT',
    // Windows: uv keeps its cache and managed Pythons here.
    'LOCALAPPDATA', 'APPDATA', 'USERPROFILE',
    'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
    'SSL_CERT_FILE', 'UV_CACHE_DIR', 'UV_PYTHON_INSTALL_DIR',
];

// Errors reach the chat, so they never include stderr or error.message: both can echo the query or a backend response.
export const WEBROUTER_ERRORS = {
    missingUv: 'WebRouter needs uv (uvx). Install it from https://docs.astral.sh/uv/',
    timeout: 'WebRouter search timed out.',
    failed: 'WebRouter search failed. Check that uv can download webrouter and that the network is available.',
    invalidOutput: 'WebRouter returned output that could not be parsed.',
};

export function webRouterEnv(source = process.env, platform = process.platform) {
    const env = {};
    if (platform !== 'win32') {
        for (const name of ENV_ALLOWLIST) {
            if (source[name] !== undefined) env[name] = source[name];
        }
        return env;
    }
    // Windows names are case-insensitive but can arrive as Path or SystemRoot; pass one copy of each, exact name first.
    for (const name of new Set(ENV_ALLOWLIST.map(n => n.toUpperCase()))) {
        const key = [name, name.toLowerCase()].find(k => source[k] !== undefined)
            ?? Object.keys(source).find(k => k.toUpperCase() === name && source[k] !== undefined);
        if (key !== undefined) env[name] = source[key];
    }
    return env;
}

export function webRouterArgs(query, maxResults) {
    return [
        '--python', '>=3.11', '--from', WEBROUTER_PACKAGE,
        'webrouter', 'search', '-n', String(maxResults), '--no-data-apis',
        '--', query,
    ];
}

/**
 * Runs one WebRouter search and returns its raw result rows ({ title, url, description, content }).
 */
export async function runWebRouterSearch({ query, maxResults, execFile = nodeExecFile, env = process.env, platform = process.platform, proxyEnv = buildProxyEnvForUrl }) {
    const clipped = Array.from(String(query)).slice(0, MAX_QUERY_CHARS).join('');
    // Like Luker's git children: a system or desktop proxy only installs a Node agent, so add it as
    // proxy variables first, then apply the allowlist.
    const source = (await proxyEnv(PROXY_PROBE_URL)) ?? env;
    return new Promise((resolve, reject) => {
        execFile('uvx', webRouterArgs(clipped, maxResults), {
            // Run from the temp dir, not Luker's data directory, so no .env file sits next to the child.
            cwd: os.tmpdir(),
            env: webRouterEnv(source, platform),
            timeout: TIMEOUT_MS,
            maxBuffer: 4 * 1024 * 1024,
            windowsHide: true,
        }, (error, stdout) => {
            if (error) {
                if (error.code === 'ENOENT') reject(new Error(WEBROUTER_ERRORS.missingUv));
                else if (error.killed || error.signal === 'SIGTERM') reject(new Error(WEBROUTER_ERRORS.timeout));
                else reject(new Error(WEBROUTER_ERRORS.failed));
                return;
            }
            try {
                const data = JSON.parse(stdout);
                if (!Array.isArray(data?.results)) throw new Error('invalid output');
                resolve(data.results);
            } catch {
                reject(new Error(WEBROUTER_ERRORS.invalidOutput));
            }
        });
    });
}
