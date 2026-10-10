import type * as vscode from 'vscode';

/**
 * Cible des providers JSON. Le sélecteur est large (tout JSON) ; isTokenDoc tranche,
 * car l'ensemble des fichiers de tokens évolue (réglage tokensGlob, dossiers Tokens Studio).
 */
export interface TokenDocs {
  selector: vscode.DocumentSelector;
  isTokenDoc: (doc: vscode.TextDocument) => boolean;
}
