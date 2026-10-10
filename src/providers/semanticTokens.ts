import * as vscode from 'vscode';
import { parseTree, type Node } from 'jsonc-parser';
import { tokenShape } from '../tokenIndex.ts';
import type { TokenDocs } from './tokenDocs.ts';

// Catégories syntaxiques propres au DTCG (et à Tokens Studio : value / type sans $). Chaque id est mappé dans package.json
// (semanticTokenScopes) vers un scope TextMate connu → couleur distincte dans tout thème.
export const legend = new vscode.SemanticTokensLegend(
  ['dsGroup', 'dsToken', 'dsValueKey', 'dsTypeKey', 'dsAlias'],
  []
);

export function registerSemanticTokens(context: vscode.ExtensionContext, tokenDocs: TokenDocs) {
  context.subscriptions.push(
    vscode.languages.registerDocumentSemanticTokensProvider(
      tokenDocs.selector,
      {
        provideDocumentSemanticTokens(doc) {
          const builder = new vscode.SemanticTokensBuilder(legend);
          if (!tokenDocs.isTokenDoc(doc)) return builder.build();
          const root = parseTree(doc.getText(), undefined, { allowTrailingComma: true });
          if (!root) return builder.build();

          const push = (offset: number, length: number, type: string) => {
            const pos = doc.positionAt(offset);
            builder.push(pos.line, pos.character, length, legend.tokenTypes.indexOf(type), 0);
          };

          // keyNode inclut les guillemets → +1 / -2 pour ne colorer que le nom
          const pushKey = (keyNode: Node, type: string) => push(keyNode.offset + 1, keyNode.length - 2, type);

          // Alias de toutes les strings d'un sous-arbre (valeurs composites comprises)
          const pushAliases = (node: Node): void => {
            if (node.type === 'string') {
              const v = String(node.value ?? '');
              for (const m of v.matchAll(/\{[^{}]+\}/g)) push(node.offset + 1 + m.index, m[0].length, 'dsAlias');
            } else if (node.type === 'property') {
              if (node.children?.[1]) pushAliases(node.children[1]);
            } else {
              for (const child of node.children ?? []) pushAliases(child);
            }
          };

          const properties = (node: Node): [Node, Node][] =>
            (node.children ?? []).flatMap((prop) =>
              prop.type === 'property' && prop.children && prop.children.length >= 2
                ? [[prop.children[0], prop.children[1]] as [Node, Node]]
                : []
            );

          // Intérieur d'un token : la clé de valeur ($value ou value), puis les métadonnées
          const walkToken = (node: Node, valueKey: string): void => {
            for (const [keyNode, valueNode] of properties(node)) {
              const key = String(keyNode.value);
              if (key === valueKey) {
                pushKey(keyNode, 'dsValueKey');
                pushAliases(valueNode);
              } else {
                // $type, $description, type, description, $extensions…
                pushKey(keyNode, 'dsTypeKey');
                if (key === '$extensions') pushAliases(valueNode);
              }
            }
          };

          const walkGroup = (node: Node): void => {
            if (node.type !== 'object') return;
            for (const [keyNode, valueNode] of properties(node)) {
              const key = String(keyNode.value);
              if (key.startsWith('$')) {
                // $type, $description, … portés par un groupe
                pushKey(keyNode, 'dsTypeKey');
              } else if (valueNode.type === 'object') {
                const shape = tokenShape(valueNode);
                pushKey(keyNode, shape ? 'dsToken' : 'dsGroup');
                if (shape) walkToken(valueNode, shape.valueKey);
                else walkGroup(valueNode);
              }
            }
          };

          walkGroup(root);
          return builder.build();
        },
      },
      legend
    )
  );
}
