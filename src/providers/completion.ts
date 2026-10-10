import * as vscode from 'vscode';
import { getLocation } from 'jsonc-parser';
import { FULL_ALIAS_RE, type TokenEntry, type TokenIndex } from '../tokenIndex.ts';
import type { TokenDocs } from './tokenDocs.ts';

/** Types acceptés pour un champ de valeur composite (typography, boxShadow, composition…), DTCG et Tokens Studio. */
const FIELD_TYPES: Record<string, string[]> = {
  color: ['color'],
  fontFamily: ['fontFamily', 'fontFamilies'],
  fontWeight: ['fontWeight', 'fontWeights'],
  fontSize: ['dimension', 'fontSizes'],
  lineHeight: ['number', 'dimension', 'lineHeights'],
  letterSpacing: ['dimension', 'letterSpacing'],
  textCase: ['textCase'],
  textDecoration: ['textDecoration'],
  typography: ['typography'],
};

const VALUE_KEYS = new Set(['$value', 'value', '$extensions']);

/**
 * Localise le token dont la valeur contient le curseur : le plus court préfixe du chemin JSON
 * suivi de $value / value / $extensions et connu de l'index. Renvoie les types attendus.
 */
function tokenAtPath(
  index: TokenIndex,
  file: string,
  path: (string | number)[]
): { tokenKey: string; expectedTypes: string[] | undefined } | undefined {
  const field = path[path.length - 1];
  for (let i = 1; i < path.length; i++) {
    if (!VALUE_KEYS.has(String(path[i]))) continue;
    const tokenKey = path.slice(0, i).join('.');
    const entry = index.entryAt(file, tokenKey);
    if (!entry) continue;
    // Valeur directe : le $type du token ; champ composite : le type du champ ; sinon pas de filtre
    const direct = i === path.length - 1 && path[i] !== '$extensions';
    const expectedTypes = direct ? (entry.type ? [entry.type] : undefined) : FIELD_TYPES[String(field)];
    return { tokenKey, expectedTypes };
  }
  // Token pas encore indexé (frappe en cours) : seule la valeur directe est reconnue
  if (field === '$value' || field === 'value') return { tokenKey: path.slice(0, -1).join('.'), expectedTypes: undefined };
  return undefined;
}

/** Résumé des valeurs résolues d'une clé, par thème : « light: #185FA5 · dark: #378ADD » */
function resolvedSummary(index: TokenIndex, key: string, themes: string[]): string {
  const parts: string[] = [];
  for (const theme of themes) {
    const r = index.resolve(key, theme);
    if (r.terminal !== null) parts.push(themes.length > 1 ? `${theme}: ${r.terminal}` : r.terminal);
  }
  return parts.join(' · ');
}

function firstColor(index: TokenIndex, key: string, themes: string[]): string | undefined {
  for (const theme of themes) {
    const r = index.resolve(key, theme);
    const last = r.chain[r.chain.length - 1];
    if (r.terminal !== null && last?.type === 'color') return r.terminal;
  }
  return undefined;
}

export function registerCompletion(
  context: vscode.ExtensionContext,
  index: TokenIndex,
  tokenDocs: TokenDocs,
  cssFilter: vscode.DocumentFilter
) {
  // --- JSON : complétion dans "$value": "{…" (ou "value", champs composites, modificateurs) ---
  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(
      tokenDocs.selector,
      {
        provideCompletionItems(doc, pos) {
          if (!tokenDocs.isTokenDoc(doc)) return undefined;
          const text = doc.getText();
          const offset = doc.offsetAt(pos);
          const loc = getLocation(text, offset);
          if (loc.isAtPropertyKey) return undefined;
          const target = tokenAtPath(index, doc.uri.fsPath, loc.path);
          if (!target) return undefined;
          const { tokenKey, expectedTypes } = target;
          const stringNode = loc.previousNode;
          if (!stringNode || stringNode.type !== 'string') return undefined;

          // Position de l'alias en cours de frappe : depuis la dernière '{' avant le curseur
          const inString = text.slice(stringNode.offset + 1, offset);
          const braceAt = inString.lastIndexOf('{');
          if (braceAt === -1) return undefined;
          const replaceRange = new vscode.Range(
            doc.positionAt(stringNode.offset + 1 + braceAt + 1),
            pos
          );

          const themes = index.themesForFile(doc.uri.fsPath);
          const candidates = new Map<string, TokenEntry>();
          for (const theme of themes) {
            for (const [key, entry] of index.themeSet(theme)) {
              if (key !== tokenKey && !candidates.has(key)) candidates.set(key, entry);
            }
          }

          const closeBrace = text[offset] === '}' ? '' : '}';
          const items: vscode.CompletionItem[] = [];
          for (const [key, entry] of candidates) {
            if (expectedTypes && entry.type && !expectedTypes.includes(entry.type)) continue;
            const isColor = entry.type === 'color';
            const item = new vscode.CompletionItem(
              key,
              isColor ? vscode.CompletionItemKind.Color : vscode.CompletionItemKind.Value
            );
            item.insertText = key + closeBrace;
            item.range = replaceRange;
            item.detail = resolvedSummary(index, key, themes);
            if (isColor) {
              // Pour le kind Color, VS Code affiche la pastille depuis une documentation hex
              const hex = firstColor(index, key, themes);
              if (hex) item.documentation = hex;
            }
            item.sortText = entry.layer.startsWith('semantic') ? '1' + key : '2' + key;
            items.push(item);
          }
          return items;
        },
      },
      '{',
      '.'
    )
  );

  // --- CSS : complétion dans var(-- ---------------------------------------
  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(
      cssFilter,
      {
        provideCompletionItems(doc, pos) {
          const prefix = doc.lineAt(pos.line).text.slice(0, pos.character);
          const m = /var\(\s*(--[A-Za-z0-9_-]*)$/.exec(prefix);
          if (!m) return undefined;
          const replaceRange = new vscode.Range(pos.line, pos.character - m[1].length, pos.line, pos.character);

          const items: vscode.CompletionItem[] = [];
          for (const [cssVar, entries] of index.cssVars()) {
            const isColor = entries.some((e) => e.type === 'color');
            const item = new vscode.CompletionItem(
              cssVar,
              isColor ? vscode.CompletionItemKind.Color : vscode.CompletionItemKind.Variable
            );
            item.range = replaceRange;
            const themes = index.themeNames();
            item.detail = resolvedSummary(index, entries[0].key, themes);
            if (isColor) {
              const hex = firstColor(index, entries[0].key, themes);
              if (hex) item.documentation = hex;
            }
            items.push(item);
          }
          return items;
        },
      },
      '-',
      '('
    )
  );
}
