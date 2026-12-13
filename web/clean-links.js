import { BRAVE_CLEAN_URLS_RULES } from './clean-urls-rules.js?v=1';

// Amazon retail hosts matching Brave's clean-urls.json rule set.
const AMAZON_HOST_RE =
  /^(?:[^.]+\.)*amazon\.(?:ae|ca|cn|co\.jp|co\.uk|co\.za|com|com\.au|com\.be|com\.br|com\.mx|com\.tr|de|eg|es|fr|ie|in|it|nl|pl|sa|se|sg)$/i;

// Amazon product URLs: /<optional-seo-slug>/dp/<ASIN>/... or /gp/product/<ASIN>/... or /gp/aw/d/<ASIN>/...
const AMAZON_PRODUCT_PATH_RE =
  /^\/(?:[^/]+\/)?(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?:\/.*)?$/i;

// Trailing /ref=... tracking segment on non-product Amazon paths (e.g. search/category/storefront).
const AMAZON_TRAILING_REF_RE = /\/ref=[^/]*\/?$/i;

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globToRegex(glob) {
  return new RegExp(`^${glob.split('*').map(escapeRegex).join('.*')}$`, 'i');
}

// Compile a Chrome/Brave match pattern like "*://*.amazon.de/*",
// "https://www.goodreads.com/book/show/*", or "*://*/*".
function compileMatchPattern(pattern) {
  if (typeof pattern !== 'string') return null;
  const match = pattern.match(/^(\*|https?):\/\/([^/]+)(\/.*)$/i);
  if (!match) return null;

  const schemePattern = match[1].toLowerCase();
  const hostPattern = match[2].toLowerCase();
  const pathPattern = match[3];

  let hostMatcher;
  if (hostPattern === '*') {
    hostMatcher = () => true;
  } else if (hostPattern.startsWith('*.')) {
    const suffix = hostPattern.slice(2);
    const dotSuffix = `.${suffix}`;
    hostMatcher = (host) => host === suffix || host.endsWith(dotSuffix);
  } else {
    hostMatcher = (host) => host === hostPattern;
  }

  const pathRegex = pathPattern === '/*' ? null : globToRegex(pathPattern);

  return {
    matches(url) {
      const proto = url.protocol.slice(0, -1).toLowerCase();
      if (schemePattern === '*') {
        if (proto !== 'http' && proto !== 'https') return false;
      } else if (proto !== schemePattern) {
        return false;
      }

      const host = url.hostname.toLowerCase();
      if (!hostMatcher(host)) return false;

      if (!pathRegex) return true;
      return pathRegex.test(`${url.pathname}${url.search}`);
    },
  };
}

function compileRules(rawRules) {
  return rawRules.map((rule) => {
    const params = new Set();
    for (const p of rule.params || []) {
      params.add(p);
      try {
        const decoded = decodeURIComponent(p);
        if (decoded !== p) params.add(decoded);
      } catch {
        // Keep raw param name if not valid URI encoding
      }
    }
    return {
      include: (rule.include || []).map(compileMatchPattern).filter(Boolean),
      exclude: (rule.exclude || []).map(compileMatchPattern).filter(Boolean),
      params,
    };
  });
}

// Global click-ID parameters that Brave strips in its native query_filter layer
// (brave-core/components/query_filter/utils.cc) in addition to clean-urls.json.
const BRAVE_QUERY_FILTER_EXTRA_RULES = [
  {
    include: ['*://*/*'],
    exclude: [],
    params: [
      'fbclid',
      'dclid',
      'msclkid',
      'mc_eid',
      'oly_anon_id',
      'oly_enc_id',
      'vero_id',
      'mkt_tok',
      '_openstat',
      'wickedid',
      'twclid',
      'li_fat_id',
    ],
  },
];

// Additional noise parameters seen on Amazon product pages (/dp/<ASIN>).
const AMAZON_PRODUCT_EXTRA_PARAMS = new Set([
  '__mk_de_DE',
  '__mk_en_US',
  '__mk_fr_FR',
  '__mk_es_ES',
  '__mk_it_IT',
  'sr',
  'ie',
]);

const COMPILED_RULES = compileRules([
  ...BRAVE_CLEAN_URLS_RULES,
  ...BRAVE_QUERY_FILTER_EXTRA_RULES,
]);

function cleanAmazonPath(url) {
  if (!AMAZON_HOST_RE.test(url.hostname)) return false;
  const origPath = url.pathname;
  const productMatch = origPath.match(AMAZON_PRODUCT_PATH_RE);
  if (productMatch) {
    const cleanPath = `/dp/${productMatch[1].toUpperCase()}`;
    if (cleanPath !== origPath) {
      url.pathname = cleanPath;
      return true;
    }
    return false;
  }
  if (AMAZON_TRAILING_REF_RE.test(origPath)) {
    const stripped = origPath.replace(AMAZON_TRAILING_REF_RE, '') || '/';
    if (stripped !== origPath) {
      url.pathname = stripped;
      return true;
    }
  }
  return false;
}

/**
 * Clean a single HTTP(S) URL using Brave's clean-urls ruleset plus Amazon path cleanup.
 * Returns { url, changed } — untouched URLs are returned verbatim.
 */
export function cleanUrl(rawUrl, rules = COMPILED_RULES) {
  if (typeof rawUrl !== 'string' || !rawUrl) {
    return { url: rawUrl, changed: false };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { url: rawUrl, changed: false };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { url: rawUrl, changed: false };
  }

  const paramsToStrip = new Set();
  for (const rule of rules) {
    const included = rule.include.some((matcher) => matcher.matches(parsed));
    if (!included) continue;
    const excluded = rule.exclude.some((matcher) => matcher.matches(parsed));
    if (excluded) continue;
    for (const p of rule.params) {
      paramsToStrip.add(p);
    }
  }

  if (AMAZON_HOST_RE.test(parsed.hostname) && AMAZON_PRODUCT_PATH_RE.test(parsed.pathname)) {
    for (const p of AMAZON_PRODUCT_EXTRA_PARAMS) {
      paramsToStrip.add(p);
    }
  }

  let changed = false;

  if (parsed.search && paramsToStrip.size > 0) {
    // Parse raw query pairs so we only rebuild when a tracking param is actually removed,
    // preserving original encoding of untouched parameters.
    const rawQuery = parsed.search.slice(1);
    const pairs = rawQuery.split('&');
    const kept = [];
    for (const pair of pairs) {
      if (!pair) continue;
      const eqIdx = pair.indexOf('=');
      const rawKey = eqIdx === -1 ? pair : pair.slice(0, eqIdx);
      let decodedKey = rawKey;
      try {
        decodedKey = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      } catch {
        // Keep raw key
      }
      if (paramsToStrip.has(rawKey) || paramsToStrip.has(decodedKey)) {
        changed = true;
      } else {
        kept.push(pair);
      }
    }
    if (changed) {
      parsed.search = kept.length > 0 ? `?${kept.join('&')}` : '';
    }
  }

  if (cleanAmazonPath(parsed)) {
    changed = true;
  }

  if (!changed) {
    return { url: rawUrl, changed: false };
  }

  // Avoid adding an unnecessary trailing slash when the original URL had none and path was '/'
  let result = parsed.toString();
  if (
    parsed.pathname === '/' &&
    !parsed.search &&
    !parsed.hash &&
    result.endsWith('/') &&
    !rawUrl.split(/[?#]/)[0].endsWith('/')
  ) {
    result = result.slice(0, -1);
  }

  return { url: result, changed: result !== rawUrl };
}

// Match HTTP(S) URLs embedded in plain text.
const HTTP_URL_RE = /https?:\/\/[^\s<>"{}|\\^`[\]]+/gi;

function splitTrailingPunctuation(candidate) {
  let url = candidate;
  let trailing = '';
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (/[.,;:!?'"\u201d\u2019\u00bb]/.test(last)) {
      trailing = last + trailing;
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const opens = (url.match(/\(/g) || []).length;
      const closes = (url.match(/\)/g) || []).length;
      if (closes > opens) {
        trailing = last + trailing;
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return { url, trailing };
}

/**
 * Clean all HTTP(S) URLs inside an arbitrary pasted text string.
 * Leaves surrounding prose, whitespace, and punctuation intact.
 */
export function cleanLinksInText(text, rules = COMPILED_RULES) {
  if (typeof text !== 'string' || !text || !/https?:\/\//i.test(text)) {
    return { text, changed: false, cleanedCount: 0, urls: [] };
  }

  const urls = [];
  let cleanedCount = 0;

  const nextText = text.replace(HTTP_URL_RE, (match) => {
    const { url, trailing } = splitTrailingPunctuation(match);
    const res = cleanUrl(url, rules);
    if (res.changed) {
      cleanedCount += 1;
      urls.push({ original: url, cleaned: res.url });
      return `${res.url}${trailing}`;
    }
    return match;
  });

  return {
    text: nextText,
    changed: cleanedCount > 0 && nextText !== text,
    cleanedCount,
    urls,
  };
}
