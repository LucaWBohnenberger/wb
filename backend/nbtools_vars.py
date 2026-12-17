# Introspecção de variáveis para o explorador do WB. NÃO é importado pelo backend: o código é enviado ao kernel
# do usuário (execução silenciosa) e vira o módulo sys.modules['_wb_vars_1'], sem tocar no namespace do usuário.
import functools
import json
import reprlib
import sys
import types

MARK = '@@WB@@'
_SKIP = {'In', 'Out', 'exit', 'quit', 'get_ipython', 'open'}
_HIDE = (types.ModuleType, type, types.FunctionType, types.BuiltinFunctionType, types.MethodType, functools.partial)
_cache = {}
_r = reprlib.Repr()
_r.maxstring = 120
_r.maxother = 120
_r.maxlist = _r.maxtuple = _r.maxset = _r.maxdict = 8


def _emit(obj):
    print(MARK + json.dumps(obj, default=str), flush=True)


def _mod(x):
    return (type(x).__module__ or '').split('.')[0]


def _tname(x):
    t = type(x)
    m = _mod(x)
    return t.__name__ if m == 'builtins' else f'{m}.{t.__name__}'


def _is_table(x):
    m, n = _mod(x), type(x).__name__
    if m == 'pandas' and n in ('DataFrame', 'Series'):
        return True
    if m == 'numpy' and n == 'ndarray' and getattr(x, 'ndim', 0) in (1, 2):
        return True
    return False


def _shape(x):
    try:
        s = getattr(x, 'shape', None)
        if isinstance(s, tuple) or (s is not None and _mod(x) in ('torch', 'tensorflow', 'jax', 'jaxlib')):
            return str(tuple(s))
    except Exception:
        pass
    if isinstance(x, (str, bytes, list, tuple, dict, set, frozenset)):
        return str(len(x))
    return ''


def _mem(x):
    try:
        m, n = _mod(x), type(x).__name__
        if m == 'numpy' and hasattr(x, 'nbytes'):
            return int(x.nbytes)
        if m == 'pandas' and n == 'DataFrame':
            return int(x.memory_usage(index=True, deep=False).sum())
        if m == 'pandas' and n in ('Series', 'Index'):
            return int(x.memory_usage(index=True, deep=False))
        if m == 'torch' and hasattr(x, 'element_size'):
            return int(x.element_size() * x.nelement())
        return int(sys.getsizeof(x))
    except Exception:
        return None


def _short(x):
    try:
        m, n = _mod(x), type(x).__name__
        if m == 'pandas' and n == 'DataFrame':
            cols = [str(c) for c in x.columns[:12]]
            return ', '.join(cols) + (' …' if len(x.columns) > 12 else '')
        if m == 'numpy' and n == 'ndarray':
            import numpy as np
            return f'{x.dtype}  ' + np.array2string(x.ravel()[:12], threshold=12, max_line_width=200, precision=4).replace('\n', ' ')[:160]
        return _r.repr(x).replace('\n', ' ')[:200]
    except Exception as e:
        return f'<repr falhou: {type(e).__name__}>'


def listvars(ns):
    out = []
    for name in sorted(ns, key=str.lower):
        if name.startswith('_') or name in _SKIP:
            continue
        x = ns[name]
        if isinstance(x, _HIDE):
            continue
        out.append({'name': name, 'type': _tname(x), 'shape': _shape(x), 'value': _short(x), 'mem': _mem(x),
                    'kind': 'table' if _is_table(x) else 'repr'})
        if len(out) >= 1000:
            break
    _emit({'vars': out})


def _fmt(v):
    if v is None:
        return 'None'
    if isinstance(v, float):
        return f'{v:.6g}'
    try:
        import numpy as np
        if isinstance(v, np.floating):
            return f'{float(v):.6g}'
    except Exception:
        pass
    s = v if isinstance(v, str) else str(v)
    return s if len(s) <= 200 else s[:200] + '…'


def _table(x):
    """(colunas, tipos, nlinhas, linha(pos)->lista, rótulo(pos), coluna(j)->sequência)"""
    m, n = _mod(x), type(x).__name__
    if m == 'pandas':
        df = x.to_frame() if n == 'Series' else x
        cols = [str(c) for c in df.columns]
        dts = [str(d) for d in df.dtypes]
        return df, cols, dts, len(df)
    import numpy as np
    a = x if x.ndim == 2 else x.reshape(-1, 1)
    return a, [str(j) for j in range(a.shape[1])], [str(a.dtype)] * a.shape[1], a.shape[0]


def _order(name, x, obj, ncol, sort, asc, filt):
    import numpy as np
    key = (id(x), getattr(x, 'shape', None), sort, asc, filt)
    c = _cache.get(name)
    if c and c[0] == key:
        return c[1]
    pandas = _mod(x) == 'pandas'
    rows = np.arange(obj.shape[0])
    if filt:
        q = filt.lower()
        if pandas:
            mask = np.zeros(len(obj), dtype=bool)
            for j in range(ncol):
                mask |= obj.iloc[:, j].astype(str).str.lower().str.contains(q, regex=False).to_numpy(dtype=bool, na_value=False)
            idx = obj.index.astype(str).str.lower().str.contains(q, regex=False)
            mask |= np.asarray(idx, dtype=bool)
        else:
            try:  # vetorizado (rápido); objetos mistos caem no laço
                mask = (np.char.find(np.char.lower(obj.astype(str)), q) >= 0).any(axis=1)
                mask |= np.char.find(rows.astype(str), q) >= 0
            except Exception:
                mask = np.array([any(q in _fmt(v).lower() for v in obj[i]) for i in range(obj.shape[0])], dtype=bool)
        rows = rows[mask]
    if sort is not None and 0 <= sort < ncol:
        col = obj.iloc[rows, sort] if pandas else obj[rows, sort]
        try:
            if pandas:
                p = col.reset_index(drop=True).sort_values(ascending=asc, kind='stable', na_position='last').index.to_numpy()
            else:
                p = np.argsort(col, kind='stable')
                if not asc:
                    p = p[::-1]
        except Exception:
            keys = [_fmt(v) for v in (col.tolist() if hasattr(col, 'tolist') else col)]
            p = np.array(sorted(range(len(keys)), key=keys.__getitem__, reverse=not asc), dtype=int)
        rows = rows[p]
    _cache[name] = (key, rows)
    return rows


def slice(ns, name, start, count, sort, asc, filt, fresh):
    if fresh:
        _cache.pop(name, None)
    x = ns[name]
    obj, cols, dts, nrows = _table(x)
    ncol = len(cols)
    rows = _order(name, x, obj, ncol, sort, asc, filt)
    sel = rows[start:start + count]
    shown = min(ncol, 500)
    if _mod(x) == 'pandas':
        part = obj.iloc[sel, :shown]
        labels = [str(i) for i in part.index]
        data = [[_fmt(v) for v in r] for r in part.itertuples(index=False, name=None)]
    else:
        part = obj[sel, :shown]
        labels = [str(int(i)) for i in sel]
        data = [[_fmt(v) for v in r] for r in part.tolist()]
    _emit({'columns': cols[:shown], 'dtypes': dts[:shown], 'index': labels, 'rows': data, 'total': int(len(rows)),
           'nrows': int(nrows), 'ncols': ncol})


def full(ns, name):
    x = ns[name]
    try:
        if _mod(x) == 'numpy' and type(x).__name__ == 'ndarray' and x.size <= 200_000:
            import numpy as np
            s = np.array2string(x, threshold=200_001, max_line_width=160)
        else:
            s = repr(x)
    except Exception as e:
        s = f'<repr falhou: {e!r}>'
    _emit({'type': _tname(x), 'repr': s[:500_000], 'truncated': len(s) > 500_000})
