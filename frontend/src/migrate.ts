// O app se chamava WN: copia as preferências salvas no navegador (chaves "wn.*") para "wb.*", uma vez.
// Importado primeiro em main.ts, antes de qualquer módulo ler o localStorage.
try {
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i)
    if (k?.startsWith('wn.')) {
      const nk = 'wb.' + k.slice(3)
      if (localStorage.getItem(nk) === null) localStorage.setItem(nk, localStorage.getItem(k)!)
    }
  }
} catch { }
export { }
