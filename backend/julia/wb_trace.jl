# Rastreador de Julia do WB: executa um arquivo/célula passo a passo com JuliaInterpreter.jl (o motor do Debugger.jl)
# e grava o mesmo formato de passos do rastreador de Python (backend/tracer.py), para a mesma interface.
#
# Uso: julia --project=~/.julia/environments/wb-trace wb_trace.jl <cfg.txt>
# cfg.txt: linhas "chave=valor" (result, target, code_file, prelude_file, root, max_steps, max_time).
#
# Só roda quando o usuário pede o rastro, num processo separado: o kernel e as execuções normais não usam o interpretador.
#
# O JuliaInterpreter 0.12 ainda não entende o código de topo rebaixado do Julia 1.12+ (:latestworld, globais
# declaradas), então: definições (function, struct, using, const…) rodam normalmente com Core.eval, e cada trecho
# de comandos entre elas vira o corpo de uma função `__wb_cell__` com `global x, y…` para as variáveis atribuídas —
# assim o interpretador só lida com corpos de função, que ele suporta bem, e a semântica é a do REPL/notebook.

const CFG = Dict{String,String}()
for ln in eachline(ARGS[1])
    i = findfirst('=', ln)
    i === nothing || (CFG[ln[1:i-1]] = ln[i+1:end])
end
const RESULT = CFG["result"]
const MAX_STEPS = parse(Int, get(CFG, "max_steps", "5000"))
const MAX_TIME = parse(Float64, get(CFG, "max_time", "5"))

# ── JSON mínimo (sem dependências) ──
jesc(s::AbstractString) = "\"" * replace(String(s), "\\" => "\\\\", "\"" => "\\\"", "\n" => "\\n", "\r" => "\\r", "\t" => "\\t",
    r"[\x00-\x1f]" => c -> "\\u" * string(UInt16(c[1]), base=16, pad=4)) * "\""
json(x::AbstractString) = jesc(x)
json(x::Symbol) = jesc(string(x))
json(x::Bool) = x ? "true" : "false"
json(x::Nothing) = "null"
json(x::Integer) = string(x)
json(x::AbstractFloat) = isfinite(x) ? string(x) : "null"
json(x::AbstractVector) = "[" * join((json(v) for v in x), ",") * "]"
json(x::AbstractDict) = "{" * join((jesc(string(k)) * ":" * json(v) for (k, v) in x), ",") * "}"
json(x) = jesc(string(x))

const RES = Dict{String,Any}("steps" => Any[], "files" => Dict{String,Any}(), "truncated" => false,
    "stdout" => "", "stderr" => "", "julia" => string(VERSION), "language" => "julia")
writeres() = open(io -> write(io, json(RES)), RESULT, "w")

const JI = try
    @eval using JuliaInterpreter
    JuliaInterpreter
catch e
    RES["error"] = "JuliaInterpreter.jl não está instalado no ambiente do rastreador.\n" * sprint(showerror, e)
    RES["missing_interpreter"] = true
    writeres()
    exit(0)
end

# ── fonte e destino ──
const ROOT = rstrip(abspath(get(CFG, "root", pwd())), '/') * "/"
target_path = get(CFG, "target", "")
const TARGET = isempty(target_path) ? "<cell>" : abspath(target_path)
const SRC = isempty(target_path) ? read(CFG["code_file"], String) : read(TARGET, String)
const PRELUDE = haskey(CFG, "prelude_file") ? read(CFG["prelude_file"], String) : ""
RES["target"] = TARGET
RES["files"][TARGET] = SRC
isempty(PRELUDE) || (RES["files"]["<prelude>"] = PRELUDE)

# ── captura de stdout/stderr em arquivos, lidos aos pedaços a cada passo ──
const OUTF = tempname(); const ERRF = tempname()
const OUTIO = open(OUTF, "w+"); const ERRIO = open(ERRF, "w+")
const OUTPOS = Ref(0); const ERRPOS = Ref(0)
take_out() = (flush(stdout); s = read(OUTF, String); n = s[OUTPOS[]+1:end]; OUTPOS[] = ncodeunits(s); n)
take_err() = (flush(stderr); s = read(ERRF, String); n = s[ERRPOS[]+1:end]; ERRPOS[] = ncodeunits(s); n)

# ── descrição de valores ──
function short_repr(v)
    s = try
        sprint((io, x) -> show(IOContext(io, :limit => true, :compact => true, :displaysize => (8, 80)), x), v)
    catch e
        "<repr falhou: $(typeof(e))>"
    end
    length(s) > 200 ? first(s, 199) * "…" : s
end
function typename_of(v)
    T = typeof(v)
    s = string(T)
    length(s) > 40 ? string(nameof(T)) : s
end
function describe(v)
    info = Dict{String,Any}("repr" => short_repr(v), "type" => typename_of(v))
    key = info["repr"]
    try
        if v isa AbstractArray
            if ndims(v) >= 2
                info["shape"] = collect(size(v))
                info["dtype"] = string(eltype(v))
            else
                info["len"] = length(v)
            end
            length(v) <= 1_000_000 && (key *= string(hash(v)))
        elseif v isa AbstractDict || v isa AbstractSet || v isa Tuple || v isa AbstractString
            info["len"] = length(v)
            key *= string(hash(v))
        end
    catch
    end
    (key, objectid(v), info)
end
interesting(name::Symbol, v) = !isempty(string(name)) && !startswith(string(name), '#') && !(v isa Function) && !(v isa Module) && !(v isa Type) && name !== :__wb_cell__

# ── divisão do código em definições e trechos de comandos ──
isdef(e) = e isa Expr && (e.head in (:function, :struct, :abstract, :primitive, :macro, :using, :import, :export, :module, :const, :baremodule, :public) ||
    (e.head === :(=) && e.args[1] isa Expr && e.args[1].head in (:call, :where)) ||
    (e.head === :block && any(isdef, e.args)) || (e.head === :toplevel))

const ASSIGN = (:(=), :(+=), :(-=), :(*=), :(/=), :(//=), :(\=), :(^=), :(%=), :(|=), :(&=), :(⊻=), :(<<=), :(>>=), :(>>>=), :(.=))
function lhs_syms!(acc, x)
    if x isa Symbol
        push!(acc, x)
    elseif x isa Expr && x.head in (:tuple, :parameters)
        foreach(a -> lhs_syms!(acc, a), x.args)
    elseif x isa Expr && x.head === :(::)
        lhs_syms!(acc, x.args[1])
    end
    acc
end
"variáveis atribuídas no escopo de topo de um trecho (viram `global` para se comportarem como no REPL)."
function assigned!(acc, e)
    e isa Expr || return acc
    e.head in (:function, :(->), :let, :struct, :macro, :module, :comprehension, :generator, :do, :quote, :local) && return acc
    if e.head in ASSIGN
        lhs_syms!(acc, e.args[1])
        assigned!(acc, e.args[2])
        return acc
    elseif e.head === :for || e.head === :while
        if e.head === :for
            spec = e.args[1]
            specs = spec isa Expr && spec.head === :block ? spec.args : [spec]
            for s in specs; s isa Expr && length(s.args) >= 2 && assigned!(acc, s.args[2]); end
        end
        # dentro do laço, só o que já é global (ou atribuído fora) importa; atribuições novas lá dentro também
        # viram globais, como no REPL
        assigned!(acc, e.args[2])
        return acc
    elseif e.head === :global
        for a in e.args; lhs_syms!(acc, a isa Expr && a.head in ASSIGN ? a.args[1] : a); end
    end
    for a in e.args; assigned!(acc, a); end
    acc
end

# ── estado do rastro ──
mutable struct FS
    fid::Int
    depth::Int
    parent::Union{Int,Nothing}
    prev::Dict{Symbol,Tuple{String,UInt,Dict{String,Any}}}
    pending::Union{Int,Nothing}
    ret::Any
    hasret::Bool
    globals::Vector{Symbol}
end
const STEPS = RES["steps"]
const FRAMES = IdDict{Any,FS}()
const NEXTFID = Ref(0)
const T0 = Ref(0.0)
struct StopTrace <: Exception
    reason::String
end

srclines = Dict{String,Vector{String}}()
function src_line(file, n)
    n === nothing && return ""
    ls = get!(srclines, file) do
        s = get(RES["files"], file, nothing)
        s === nothing && isfile(file) && (s = (RES["files"][file] = read(file, String)))
        s === nothing ? String[] : split(s, '\n')
    end
    1 <= n <= length(ls) ? strip(ls[n]) : ""
end

framefile(f) = (try string(JI.getfile(f)) catch; TARGET end)
function framefn(f)
    sc = JI.scopeof(f)
    sc isa Method || return "<module>"
    sc.name === :__wb_cell__ ? "<module>" : string(sc.name)
end
lineof(f) = (try JI.linenumber(f) catch; nothing end)

function snapshot(f, fs)
    out = Dict{Symbol,Tuple{String,UInt,Dict{String,Any}}}()
    for v in JI.locals(f)
        interesting(v.name, v.value) && (out[v.name] = describe(v.value))
    end
    for g in fs.globals
        if Base.invokelatest(isdefined, Main, g)
            val = Base.invokelatest(getglobal, Main, g)
            interesting(g, val) && (out[g] = describe(val))
        end
    end
    out
end
function diff(prev, cur)
    ch = Any[]
    for (k, (key, oid, info)) in cur
        p = get(prev, k, nothing)
        if p === nothing
            push!(ch, merge(info, Dict{String,Any}("name" => string(k), "kind" => "new")))
        elseif p[1] != key
            push!(ch, merge(info, Dict{String,Any}("name" => string(k), "kind" => p[2] == oid ? "mut" : "set", "before" => p[3]["repr"])))
        end
    end
    for (k, p) in prev
        haskey(cur, k) || push!(ch, Dict{String,Any}("name" => string(k), "kind" => "del", "before" => p[3]["repr"]))
    end
    sort!(ch, by = c -> c["name"])
end

function emit(f, fs, ev, line; kw...)
    length(STEPS) >= MAX_STEPS && throw(StopTrace("passos"))
    time() - T0[] > MAX_TIME && throw(StopTrace("tempo"))
    file = framefile(f)
    st = Dict{String,Any}("i" => length(STEPS), "event" => ev, "file" => file, "line" => something(line, 1),
        "fn" => framefn(f), "depth" => fs.depth, "fid" => fs.fid, "src" => src_line(file, line))
    for (k, v) in kw
        (v === nothing || (v isa AbstractVector && isempty(v)) || (v isa AbstractDict && isempty(v))) || (st[string(k)] = v)
    end
    o = take_out(); e = take_err()
    isempty(o) || (st["stdout"] = o)
    isempty(e) || (st["stderr"] = e)
    push!(STEPS, st)
end

function finalize!(f, fs; exc = nothing)
    if fs.pending === nothing
        exc === nothing || emit(f, fs, "exception", lineof(f); exc = exc)
        return
    end
    cur = snapshot(f, fs)
    ch = diff(fs.prev, cur)
    fs.prev = cur
    line = fs.pending; fs.pending = nothing
    emit(f, fs, exc === nothing ? "line" : "exception", line; changes = ch, exc = exc)
end

function chain(root)
    c = Any[]
    f = root
    while f !== nothing
        push!(c, f)
        f = f.callee
    end
    c
end

"nome no chamador que aponta para o mesmo objeto (para dizer 'x virou a dentro de f')."
function same_name(fs, v)
    (v === nothing || v isa Bool || v isa Number) && return nothing
    for (k, (_, oid, _)) in fs.prev
        oid == objectid(v) && return string(k)
    end
    nothing
end

function on_call(f, parentf, depth, globals)
    pfs = parentf === nothing ? nothing : FRAMES[parentf]
    fs = FS(NEXTFID[] += 1, depth, pfs === nothing ? nothing : pfs.fid, Dict(), nothing, nothing, false, globals)
    FRAMES[f] = fs
    cur = snapshot(f, fs)
    fs.prev = cur
    kind = framefn(f) == "<module>" ? "pre" : "arg"
    args = Any[merge(info, Dict{String,Any}("name" => string(k), "kind" => kind)) for (k, (_, _, info)) in cur]
    sort!(args, by = c -> c["name"])
    passed = Dict{String,Any}()
    if pfs !== nothing
        for (k, (_, oid, _)) in cur
            n = same_name(pfs, (try JI.locals(f)[findfirst(v -> v.name === k, JI.locals(f))].value catch; nothing end))
            n !== nothing && n != string(k) && (passed[string(k)] = n)
        end
    end
    emit(f, fs, "call", lineof(f); changes = args, parent = fs.parent,
        caller_line = parentf === nothing ? nothing : lineof(parentf), passed = passed)
    fs
end

function on_return(f, fs, parentf)
    finalize!(f, fs)
    if fs.hasret
        info = describe(fs.ret)[3]
        pfs = parentf === nothing ? nothing : get(FRAMES, parentf, nothing)
        emit(f, fs, "return", lineof(f); ret = info, ret_from = (v = fs.ret; v isa Number || v === nothing ? nothing : same_name(fs, v)))
    else
        emit(f, fs, "return", lineof(f); unwound = true)
    end
    delete!(FRAMES, f)
end

const BASE_COMPILED = Set{Module}([Base, Core])
"só o código do usuário (Main, prelude e arquivos da pasta) é interpretado; bibliotecas rodam compiladas."
function refresh_compiled!()
    for m in (Base, Core)
        push!(JI.compiled_modules, m)
    end
    for (_, m) in Base.loaded_modules
        m === Main || push!(JI.compiled_modules, m)
    end
end

function exc_text(e)
    msg = first(sprint(showerror, e), 300)
    tn = string(nameof(typeof(e)))
    startswith(msg, tn) ? msg : tn * ": " * msg
end

function fmt_error(e, bt = nothing)
    s = sprint(showerror, e)
    length(s) > 3000 ? first(s, 3000) * "…" : s
end

"a instrução atual chama uma função do usuário (interpretável)? Então entra nela; senão anda uma expressão."
function enters_user_code(frame, stmt)
    stmt isa Expr || return false
    stmt.head === :(=) && (stmt = stmt.args[2])
    stmt isa Expr && stmt.head in (:call, :invoke) || return false
    fexpr = stmt.head === :invoke ? stmt.args[2] : stmt.args[1]
    f = try
        JI.lookup(frame, fexpr)
    catch
        return false
    end
    f isa Core.Builtin && return false
    if f isa Core.IntrinsicFunction
        return false
    end
    m = try
        parentmodule(f)
    catch
        return false
    end
    # Base/Core e pacotes rodam compilados; só funções definidas no código do usuário (Main) são rastreadas.
    # (Chamadas indiretas como map(sq, x) ou sq.(x) rodam sem entrar: o resultado aparece na linha.)
    return m === Main
end

"roda um trecho de comandos de topo, embrulhado em __wb_cell__, passo a passo."
function run_segment(stmts)
    all(x -> x isa LineNumberNode, stmts) && return
    gl = unique(foldl(assigned!, stmts; init = Symbol[]))
    body = isempty(gl) ? Expr(:block, stmts...) : Expr(:block, Expr(:global, gl...), stmts...)
    Core.eval(Main, Expr(:function, Expr(:call, :__wb_cell__), body))
    fn = Base.invokelatest(getglobal, Main, :__wb_cell__)
    refresh_compiled!()
    frame = Base.invokelatest(JI.enter_call, fn)
    frame === nothing && return
    stack = Any[]               # cadeia de frames da última iteração
    while true
        cur = chain(JI.root(frame))
        # frames que terminaram desde o último passo
        while !isempty(stack) && !any(x -> x === stack[end], cur)
            g = pop!(stack)
            on_return(g, FRAMES[g], isempty(stack) ? nothing : stack[end])
        end
        # frames novos (chamadas)
        for (d, g) in enumerate(cur)
            if !haskey(FRAMES, g)
                on_call(g, d == 1 ? nothing : cur[d-1], d - 1, d == 1 ? gl : Symbol[])
                push!(stack, g)
            end
        end
        leaf = cur[end]
        fs = FRAMES[leaf]
        ln = lineof(leaf)
        if ln !== fs.pending
            fs.pending === nothing || finalize!(leaf, fs)
            fs.pending = ln
        end
        stmt = JI.pc_expr(leaf)
        if JI.is_return(stmt)
            try
                fs.ret = JI.get_return(leaf); fs.hasret = true
            catch
            end
        end
        cmd = enters_user_code(leaf, stmt) ? :s : :se
        r = try
            Base.invokelatest(JI.debug_command, frame, cmd)
        catch e
            e isa StopTrace && rethrow()
            # exceção do código do usuário: marca o passo onde ela aconteceu e desempilha
            finalize!(leaf, fs; exc = exc_text(e))
            for i in length(stack):-1:1
                g = stack[i]
                emit(g, FRAMES[g], "return", lineof(g); unwound = true)
            end
            throw(e)
        end
        if r !== nothing
            frame = r[1]
        else
            # terminou: fecha tudo que ainda está aberto
            for i in length(stack):-1:1
                g = stack[i]
                on_return(g, FRAMES[g], i == 1 ? nothing : stack[i-1])
            end
            return
        end
    end
end

function run_code(src, file)
    ex = Meta.parseall(src; filename = file)
    seg = Any[]
    lnn = LineNumberNode(1, Symbol(file))
    for e in ex.args
        if e isa LineNumberNode
            lnn = e
            push!(seg, e)
            continue
        end
        if e isa Expr && e.head in (:error, :incomplete)
            m = e.args[1]
            error((e.head === :error ? "Erro de sintaxe:\n" : "Código incompleto:\n") * (m isa Exception ? sprint(showerror, m) : string(m)))
        end
        if isdef(macroexpand(Main, e))
            run_segment(seg); empty!(seg)
            Core.eval(Main, Expr(:toplevel, lnn, e))
        else
            push!(seg, e)
        end
    end
    run_segment(seg)
end

function main()
    redirect_stdout(OUTIO); redirect_stderr(ERRIO)
    if !isempty(PRELUDE)
        try
            Base.invokelatest(include_string, Main, PRELUDE, "<prelude>")
        catch e
            RES["error"] = "Erro ao executar as células anteriores (pré-requisitos):\n" * fmt_error(e)
            RES["prelude_failed"] = true
            return
        end
        take_out(); take_err()
    end
    isempty(target_path) || push!(LOAD_PATH, dirname(TARGET))
    T0[] = time()
    try
        run_code(SRC, TARGET)
    catch e
        if e isa StopTrace
            RES["truncated"] = e.reason
        else
            RES["error"] = fmt_error(e)
        end
    end
end

try
    main()
finally
    try
        RES["stdout"] = read(OUTF, String)
        RES["stderr"] = read(ERRF, String)
    catch
    end
    used = Set(String(s["file"]) for s in STEPS)
    for f in used
        haskey(RES["files"], f) || (RES["files"][f] = isfile(f) ? read(f, String) : "")
    end
    writeres()
end
