// Estado global compartilhado entre os módulos.
export const app = {
  info: {} as any,                // resposta de /api/info
  folder: '' as string,
  settings: {} as any,
  git: null as any,               // último status do git
  gitFiles: new Map<string, string>(), // caminho absoluto -> letra de status
}
