# julia index.jl <saída.json>
# Índice estático para autocomplete e documentação instantâneos (sem precisar de kernel):
#   modules[mod][nome] = [tipo, [assinaturas], resumo]     docs["Mod.nome"] = docstring em Markdown
#   latex["\\alpha"] = "α"                                   packages = nomes de pacotes do ambiente
# Carrega Base, stdlibs e os pacotes do ambiente padrão do usuário (os que falharem são ignorados).
using Markdown, InteractiveUtils
import REPL, Pkg

const OUT = ARGS[1]
# modo "um pacote": julia --project=<projeto> index.jl saída.json --only ForwardDiff[,Outro]
const ONLY = length(ARGS) >= 3 && ARGS[2] == "--only" ? String.(split(ARGS[3], ",")) : nothing
const STDLIBS = [:LinearAlgebra, :Statistics, :Random, :Printf, :Dates, :SparseArrays, :Test, :Distributed,
                 :DelimitedFiles, :InteractiveUtils, :Markdown, :Profile, :Logging, :Serialization, :Unicode, :Pkg,
                 :Base64, :SHA, :UUIDs, :Downloads, :TOML, :Mmap, :SharedArrays, :FileWatching, :Sockets]

mods = ONLY === nothing ? Module[Base, Core, Base.Iterators, Base.Threads, Base.Math, Base.Filesystem] : Module[]
for s in (ONLY === nothing ? STDLIBS : Symbol[])
    try
        @eval using $s
        push!(mods, getfield(Main, s))
    catch
    end
end

deps = ONLY !== nothing ? ONLY : try
    collect(keys(Pkg.project().dependencies))
catch
    String[]
end
const SKIP = Set(["IJulia", "LanguageServer", "SymbolServer", "StaticLint", "Revise", "PackageCompiler", "Conda", "PyCall", "PythonCall"])
for d in deps
    ONLY === nothing && d in SKIP && continue
    try
        @eval using $(Symbol(d))
        push!(mods, getfield(Main, Symbol(d)))
        println(stderr, "ok  ", d)
    catch e
        println(stderr, "erro ", d, ": ", sprint(showerror, e)[1:min(end, 200)])
    end
end

kind(v) = v isa Module ? "m" : v isa Function ? "f" : v isa Type ? "t" : "c"

function summary(md)
    md isa Markdown.MD || return ""
    for block in md.content
        block isa Markdown.MD && (s = summary(block); isempty(s) || return s)
        block isa Markdown.Paragraph || continue
        text = strip(replace(Markdown.plain(block), r"\s+" => " ", "`" => ""))
        isempty(text) || return length(text) > 240 ? first(text, 237) * "…" : text
    end
    ""
end

codes(md) = md isa Markdown.MD ? reduce(vcat, map(codes, md.content); init = Markdown.Code[]) :
            md isa Markdown.Code ? [md] : Markdown.Code[]

function signatures(n, value, md)
    found = String[]
    short = lstrip(string(n), '@')
    rx = Regex("^(?:[\\w.]+\\.)?@?" * replace(short, r"([^\w])" => s"\\\1") * "(\\(.*\\))(?:\\s*(?:->|::)\\s*(.+))?\$")
    if md isa Markdown.MD
        for c in codes(md), line in split(c.code, '\n')
            m = match(rx, strip(line))
            m === nothing || length(found) >= 6 || push!(found, short * m[1] * (m[2] === nothing ? "" : " -> " * m[2]))
        end
    end
    if isempty(found) && value isa Function && !(value isa Core.Builtin)
        ms = try sort!(collect(methods(value)), by = m -> m.nargs) catch; [] end
        for m in ms
            length(found) >= 5 && break
            decls = try Base.arg_decl_parts(m)[2][2:end] catch; continue end
            startswith(string(n), "@") && length(decls) >= 2 && (decls = decls[3:end])
            args = [isempty(t) || t == "Any" ? a : "$a::$t" for (a, t) in decls]
            kws = try Base.kwarg_decl(m) catch; Symbol[] end
            s = short * "(" * join(args, ", ") * (isempty(kws) ? "" : "; " * join(kws, ", ")) * ")"
            s in found || push!(found, s)
        end
    end
    found
end

function docmd(mod, n)
    try
        b = Docs.Binding(mod, n)
        # só docstrings existentes (Docs.doc gera texto genérico para nomes sem docstring)
        has = any(m -> haskey(Docs.meta(m), b) || haskey(Docs.meta(m), Docs.aliasof(b)), Docs.modules)
        has || return nothing
        return Docs.doc(b)
    catch
        return nothing
    end
end

modules = Dict{String,Any}()
docs = Dict{String,String}()
for mod in mods
    mname = string(nameof(mod))
    entries = Dict{String,Any}()
    ns = try names(mod) catch; Symbol[] end
    mod in (Base, Core) && (ns = unique!(vcat(ns, filter(n -> !startswith(string(n), "#") && Base.isexported(mod, n), names(mod; all = true)))))
    # pacotes costumam ser usados qualificados (FD.gradient): inclui também os nomes públicos ou documentados
    if !(mod in (Base, Core)) && !(mod in getfield.(Ref(Main), filter(s -> isdefined(Main, s), STDLIBS)))
        pub(n) = (isdefined(Base, :ispublic) && Base.ispublic(mod, n)) || docmd(mod, n) !== nothing
        own(n) = try v = getglobal(mod, n); !(v isa Function || v isa Type) || parentmodule(v) === mod catch; false end
        extra = filter(n -> (c = string(n)[1]; c != '#' && c != '_') && isdefined(mod, n) && own(n) && pub(n), names(mod; all = true))
        ns = unique!(vcat(ns, extra))
    end
    for n in ns
        s = string(n)
        (startswith(s, "#") || n == nameof(mod)) && continue
        isdefined(mod, n) || continue
        v = try getglobal(mod, n) catch; continue end
        md = docmd(mod, n)
        k = startswith(s, "@") ? "x" : kind(v)
        entries[s] = Any[k, signatures(n, v, md), summary(md)]
        if md !== nothing
            txt = try string(md) catch; "" end
            isempty(txt) || (docs["$mname.$s"] = length(txt) > 12000 ? first(txt, 12000) * "\n…" : txt)
        end
    end
    modules[mname] = entries
    println(stderr, mname, ": ", length(entries))
end

latex = Dict{String,String}()
if ONLY === nothing
    for (k, v) in REPL.REPLCompletions.latex_symbols
        latex[k] = v
    end
    for (k, v) in REPL.REPLCompletions.emoji_symbols
        latex[k] = v
    end
end

keywords = ["function", "end", "if", "elseif", "else", "for", "while", "begin", "let", "struct", "mutable struct",
            "module", "using", "import", "export", "return", "break", "continue", "try", "catch", "finally", "do",
            "macro", "quote", "const", "local", "global", "abstract type", "primitive type", "where", "in", "isa",
            "true", "false", "nothing", "missing"]

# JSON mínimo (sem depender de pacotes)
function esc(s::AbstractString)
    io = IOBuffer()
    for c in s
        if c == '"' print(io, "\\\"")
        elseif c == '\\' print(io, "\\\\")
        elseif c == '\n' print(io, "\\n")
        elseif c == '\r' print(io, "\\r")
        elseif c == '\t' print(io, "\\t")
        elseif c < ' ' print(io, "\\u", lpad(string(UInt16(c), base = 16), 4, '0'))
        else print(io, c) end
    end
    String(take!(io))
end
j(x::AbstractString) = "\"" * esc(x) * "\""
j(x::Number) = string(x)
j(x::AbstractVector) = "[" * join(map(j, x), ",") * "]"
j(x::AbstractDict) = "{" * join(["$(j(string(k))):$(j(v))" for (k, v) in x], ",") * "}"

mkpath(dirname(OUT))
open(OUT * ".tmp", "w") do io
    print(io, "{\"version\":", j(string(VERSION)), ",\"modules\":", j(modules), ",\"docs\":", j(docs),
          ",\"latex\":", j(latex), ",\"keywords\":", j(keywords), ",\"packages\":", j(sort(vcat(deps, string.(STDLIBS)))), "}")
end
mv(OUT * ".tmp", OUT; force = true)
println(stderr, "índice salvo em ", OUT)
