// Modèle central des design tokens.
// IMPORTANT : ce module n'importe JAMAIS 'vscode' — il reste testable en pur Node.
import { parseTree, findNodeAtLocation, getNodeValue, type Node } from 'jsonc-parser';

export interface Span {
  offset: number;
  length: number;
}

/** Référence {x.y.z} trouvée dans un token, avec sa position dans le fichier. */
export interface TokenRef {
  /** Clé référencée, ex. 'color.blue.600' */
  key: string;
  /** Position de l'alias, accolades comprises */
  span: Span;
}

/**
 * Format source du token :
 * - 'dtcg' : clés $value / $type (W3C Design Tokens Community Group)
 * - 'tokens-studio' : clés value / type sans $ (format historique Tokens Studio for Figma)
 */
export type TokenFormat = 'dtcg' | 'tokens-studio';

export interface TokenEntry {
  /** Chemin du token, ex. ['color', 'action', 'primary'] */
  path: string[];
  /** Clé pointée, ex. 'color.action.primary' */
  key: string;
  /** Nom de la custom property générée, ex. '--color-action-primary' */
  cssVar: string;
  /** $value brut : '#185FA5' ou '{color.blue.600}' ; JSON compact pour une valeur composite (typography, boxShadow…) */
  value: string;
  /** $type déclaré ('color', 'dimension', …) */
  type: string | undefined;
  /** Format source du token */
  format: TokenFormat;
  /** Alias présents dans la valeur (composites compris) et dans $extensions.studio.tokens (modificateurs) */
  refs: TokenRef[];
  /** Chemin absolu du fichier de définition */
  file: string;
  /** Position de la clé du token (cible du go-to-definition) */
  nameSpan: Span;
  /** Position du nœud $value — string guillemets compris, ou objet/tableau composite (cible des squiggles) */
  valueSpan: Span;
  /** '<kind>' ou '<kind>:<theme>', kind ∈ core | component | semantic. Ex. 'core', 'semantic:light', 'semantic:wonder-dark' */
  layer: string;
}

export interface ResolveResult {
  /** Chaîne d'entrées suivies, dans l'ordre */
  chain: TokenEntry[];
  /** Valeur littérale finale, ou null si cassé / cycle */
  terminal: string | null;
  /** Clé introuvable, si la résolution a échoué */
  missing?: string;
  /** Clé sur laquelle un cycle a été détecté */
  cycleAt?: string;
}

/** Alias DTCG {a.b.c} — global, réutiliser avec .matchAll */
export const ALIAS_RE = /\{([^{}]+)\}/g;
/** Un $value qui est exactement un alias */
export const FULL_ALIAS_RE = /^\{([^{}]+)\}$/;

// Layout par dossiers : semantic/<theme>.json ou semantic/<marque>/<mode>.json (thème '<marque>-<mode>',
// layout Tokens Studio), suffixe .tokens.json accepté ; component(s)/**/*.json
const SEMANTIC_DIR_RE = /(?:^|[\\/])semantic[\\/]((?:[^\\/]+[\\/])?[^\\/]+?)(?:\.tokens)?\.json$/;
const COMPONENT_DIR_RE = /(?:^|[\\/])components?[\\/]/;
// Layout par fichiers : core.json, components.json, semantic.json, et leurs variantes
// par thème components.<theme>.json / semantic.<theme>.json (suffixe .tokens.json accepté)
const FLAT_FILE_RE = /(?:^|[\\/])(core|components?|semantic)(?:\.([^.\\/]+))?(?:\.tokens)?\.json$/;

/** Thème porté par une couche ('semantic:light' → 'light'), ou undefined pour une couche partagée. */
export function layerTheme(layer: string): string | undefined {
  const i = layer.indexOf(':');
  return i === -1 ? undefined : layer.slice(i + 1);
}

export function inferLayer(file: string): string {
  const dir = SEMANTIC_DIR_RE.exec(file);
  if (dir) return `semantic:${dir[1].replace(/[\\/]/g, '-')}`;
  if (COMPONENT_DIR_RE.test(file)) return 'component';
  const flat = FLAT_FILE_RE.exec(file);
  if (flat) {
    const kind = flat[1] === 'components' ? 'component' : flat[1];
    // core.<x>.json n'a pas de sens par thème : la couche core reste partagée
    return flat[2] && kind !== 'core' ? `${kind}:${flat[2]}` : kind;
  }
  return 'core';
}

export interface TokenShape {
  format: TokenFormat;
  valueNode: Node;
  typeNode: Node | undefined;
  /** Clé portant la valeur : '$value' ou 'value' */
  valueKey: '$value' | 'value';
}

/**
 * Un objet est-il un token ? DTCG : il porte $value. Tokens Studio : il porte `value`
 * accompagné de `type`, ou une valeur non-objet (les tokens sans type existent).
 * Un objet `value` sans `type` reste un groupe (un token nommé « value »).
 */
export function tokenShape(node: Node): TokenShape | undefined {
  if (node.type !== 'object') return undefined;
  const dtcg = findNodeAtLocation(node, ['$value']);
  if (dtcg !== undefined) {
    return { format: 'dtcg', valueNode: dtcg, typeNode: findNodeAtLocation(node, ['$type']), valueKey: '$value' };
  }
  const studio = findNodeAtLocation(node, ['value']);
  if (studio === undefined) return undefined;
  const typeNode = findNodeAtLocation(node, ['type']);
  if (typeNode?.type === 'string' || studio.type !== 'object') {
    return { format: 'tokens-studio', valueNode: studio, typeNode, valueKey: 'value' };
  }
  return undefined;
}

/** Alias {x.y.z} de toutes les strings d'un sous-arbre JSON (valeurs composites comprises). */
function collectRefs(node: Node | undefined, refs: TokenRef[]): void {
  if (!node) return;
  if (node.type === 'string') {
    // +1 saute le guillemet ouvrant
    for (const m of String(node.value ?? '').matchAll(ALIAS_RE)) {
      refs.push({ key: m[1].trim(), span: { offset: node.offset + 1 + m.index, length: m[0].length } });
    }
  } else if (node.type === 'property') {
    collectRefs(node.children?.[1], refs);
  } else {
    for (const child of node.children ?? []) collectRefs(child, refs);
  }
}

/** Extrait les tokens d'un fichier DTCG ou Tokens Studio (un nœud objet token = un token). */
export function parseTokensFile(file: string, text: string): TokenEntry[] {
  const entries: TokenEntry[] = [];
  const root = parseTree(text, undefined, { allowTrailingComma: true });
  if (!root || root.type !== 'object') return entries;
  const layer = inferLayer(file);

  const walk = (node: Node, path: string[]): void => {
    if (node.type !== 'object' || !node.children) return;
    for (const prop of node.children) {
      if (prop.type !== 'property' || !prop.children || prop.children.length < 2) continue;
      const [keyNode, valueNode] = prop.children;
      const key = String(keyNode.value);
      if (key.startsWith('$')) continue;
      if (valueNode.type !== 'object') continue;

      const shape = tokenShape(valueNode);
      if (shape !== undefined) {
        const { valueNode: v, typeNode } = shape;
        const p = [...path, key];
        const refs: TokenRef[] = [];
        collectRefs(v, refs);
        // Modificateurs Tokens Studio (mix, alpha…) : leurs alias sont aussi des références
        collectRefs(findNodeAtLocation(valueNode, ['$extensions', 'studio.tokens']), refs);
        entries.push({
          path: p,
          key: p.join('.'),
          cssVar: '--' + p.join('-'),
          value:
            v.type === 'object' || v.type === 'array'
              ? JSON.stringify(getNodeValue(v))
              : String(v.value ?? ''),
          type: typeNode ? String(typeNode.value) : undefined,
          format: shape.format,
          refs,
          file,
          nameSpan: { offset: keyNode.offset, length: keyNode.length },
          valueSpan: { offset: v.offset, length: v.length },
          layer,
        });
      } else {
        walk(valueNode, [...path, key]);
      }
    }
  };

  walk(root, []);
  return entries;
}

export class TokenIndex {
  private byFile = new Map<string, TokenEntry[]>();
  private cache: {
    themes: Map<string, Map<string, TokenEntry>>;
    cssVars: Map<string, TokenEntry[]>;
  } | null = null;

  indexFile(file: string, text: string): void {
    this.byFile.set(file, parseTokensFile(file, text));
    this.cache = null;
  }

  removeFile(file: string): void {
    this.byFile.delete(file);
    this.cache = null;
  }

  files(): string[] {
    return [...this.byFile.keys()];
  }

  hasFile(file: string): boolean {
    return this.byFile.has(file);
  }

  entries(): TokenEntry[] {
    return [...this.byFile.values()].flat();
  }

  /** Noms de thèmes, 'light' (ou '<marque>-light') d'abord si présent ; ['default'] s'il n'y a aucune couche sémantique. */
  themeNames(): string[] {
    const names = [...this.buildCache().themes.keys()];
    return names.length ? names : ['default'];
  }

  /** L'ensemble résolvable pour un thème : couches partagées + couches de CE thème (miroir de build.js). */
  themeSet(theme: string): Map<string, TokenEntry> {
    return this.buildCache().themes.get(theme) ?? this.sharedSet();
  }

  /** Thèmes contre lesquels valider une référence écrite dans ce fichier. */
  themesForFile(file: string): string[] {
    const theme = layerTheme(inferLayer(file));
    return theme ? [theme] : this.themeNames();
  }

  /** Reverse map custom property CSS → définitions (une par thème pour la couche sémantique). */
  cssVars(): Map<string, TokenEntry[]> {
    return this.buildCache().cssVars;
  }

  entryAt(file: string, key: string): TokenEntry | undefined {
    return this.byFile.get(file)?.find((e) => e.key === key);
  }

  /** Suit les alias jusqu'à une valeur littérale, avec détection de cycle. */
  resolve(key: string, theme: string): ResolveResult {
    const set = this.themeSet(theme);
    const chain: TokenEntry[] = [];
    const visited = new Set<string>();
    let current = key;
    for (;;) {
      if (visited.has(current)) return { chain, terminal: null, cycleAt: current };
      visited.add(current);
      const entry = set.get(current);
      if (!entry) return { chain, terminal: null, missing: current };
      chain.push(entry);
      const m = FULL_ALIAS_RE.exec(entry.value.trim());
      if (!m) return { chain, terminal: entry.value };
      current = m[1].trim();
    }
  }

  private sharedSet(): Map<string, TokenEntry> {
    const shared = new Map<string, TokenEntry>();
    for (const entries of this.byFile.values()) {
      for (const e of entries) {
        if (layerTheme(e.layer) === undefined) shared.set(e.key, e);
      }
    }
    return shared;
  }

  private buildCache() {
    if (this.cache) return this.cache;

    const shared = this.sharedSet();
    // Entrées propres à un thème (semantic:<theme>, component:<theme>), regroupées par thème
    const themed = new Map<string, TokenEntry[]>();
    for (const entries of this.byFile.values()) {
      for (const e of entries) {
        const theme = layerTheme(e.layer);
        if (theme === undefined) continue;
        const list = themed.get(theme) ?? [];
        list.push(e);
        themed.set(theme, list);
      }
    }

    // 'light' puis '<marque>-light' d'abord, pour des résolutions déterministes côté hover/couleurs
    const rank = (t: string) => (t === 'light' ? 0 : /[-/]light$/.test(t) ? 1 : 2);
    const themeOrder = [...themed.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));

    const themes = new Map<string, Map<string, TokenEntry>>();
    for (const theme of themeOrder) {
      const set = new Map(shared);
      for (const e of themed.get(theme)!) set.set(e.key, e);
      themes.set(theme, set);
    }

    const cssVars = new Map<string, TokenEntry[]>();
    for (const entries of this.byFile.values()) {
      for (const e of entries) {
        const list = cssVars.get(e.cssVar) ?? [];
        list.push(e);
        cssVars.set(e.cssVar, list);
      }
    }

    this.cache = { themes, cssVars };
    return this.cache;
  }
}
