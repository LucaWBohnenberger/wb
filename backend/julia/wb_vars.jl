# Introspecção de variáveis para o explorador do WB. Enviado ao kernel Julia do usuário (execução silenciosa) e
# definido como o módulo Main.__WNVars1; só lê Main, nunca altera variáveis do usuário.
module __WNVars1

const MARK = "@@WB@@"
const CACHE = Dict{Symbol,Any}()
const SKIP = (:ans, :Base, :Core, :Main, :include, :eval, :In, :Out, :IJulia)

function jstr(io, s::AbstractString)
    print(io, '"')
    for c in s
        if !isvalid(c)
            print(io, '�')
        elseif c == '"'
            print(io, "\\\"")
        elseif c == '\\'
            print(io, "\\\\")
        elseif c == '\n'
            print(io, "\\n")
        elseif c == '\r'
            print(io, "\\r")
        elseif c == '\t'
            print(io, "\\t")
        elseif c < ' '
            print(io, "\\u", string(UInt32(c), base=16, pad=4))
        else
            print(io, c)
        end
    end
    print(io, '"')
end
json(io, x::AbstractString) = jstr(io, x)
json(io, x::Symbol) = jstr(io, string(x))
json(io, x::Bool) = print(io, x ? "true" : "false")
json(io, x::Integer) = print(io, x)
json(io, x::AbstractFloat) = isfinite(x) ? print(io, x) : print(io, "null")
json(io, ::Nothing) = print(io, "null")
json(io, x) = jstr(io, string(x))
function json(io, x::Union{AbstractVector,Tuple})
    print(io, '[')
    for (i, v) in enumerate(x)
        i > 1 && print(io, ',')
        json(io, v)
    end
    print(io, ']')
end
function json(io, x::AbstractDict)
    print(io, '{')
    first = true
    for (k, v) in x
        first || print(io, ',')
        first = false
        jstr(io, string(k))
        print(io, ':')
        json(io, v)
    end
    print(io, '}')
end
function emit(x)
    io = IOBuffer()
    json(io, x)
    println(MARK, String(take!(io)))
    flush(stdout)
end

isdf(x) = nameof(typeof(x)) === :DataFrame
istable(x) = isdf(x) || (x isa AbstractArray && ndims(x) in (1, 2))
tname(x) = (T = typeof(x); s = string(T); length(s) > 60 ? string(nameof(T)) : s)
shape(x) = isdf(x) || x isa AbstractArray ? join(string.(size(x)), "×") :
           x isa Union{AbstractString,AbstractDict,AbstractSet,Tuple,NamedTuple} ? string(length(x)) : ""
function mem(x)
    try
        x isa Array && isbitstype(eltype(x)) && return sizeof(x)
        x isa Union{Number,AbstractString,Char} && return sizeof(x)
        isdf(x) && return sum(j -> (c = x[!, j]; c isa Array && isbitstype(eltype(c)) ? sizeof(c) : 0), 1:size(x, 2); init=0)
    catch
    end
    nothing
end
function short(x)
    s = try
        (isdf(x) || x isa AbstractArray) && !(x isa AbstractVector && length(x) <= 12) ? summary(x) :
            sprint(show, x; context=(:compact => true, :limit => true))
    catch e
        "<show falhou: $(typeof(e))>"
    end
    s = replace(s, '\n' => ' ')
    length(s) > 200 ? first(s, 200) * "…" : s
end

function listvars()
    out = []
    for n in sort!(names(Main; all=true, imported=false); by=s -> lowercase(string(s)))
        s = string(n)
        (startswith(s, "#") || startswith(s, "_") || n in SKIP) && continue
        isdefined(Main, n) || continue
        x = try
            getfield(Main, n)
        catch
            continue
        end
        (x isa Module || x isa Function || x isa Type) && continue
        push!(out, Dict("name" => s, "type" => tname(x), "shape" => shape(x), "value" => short(x), "mem" => mem(x),
                        "kind" => istable(x) ? "table" : "repr"))
        length(out) >= 1000 && break
    end
    emit(Dict("vars" => out))
end

ncols(x) = isdf(x) ? size(x, 2) : ndims(x) == 1 ? 1 : size(x, 2)
colnames(x) = isdf(x) ? string.(names(x)) : [string(j) for j in 1:ncols(x)]
coltypes(x) = isdf(x) ? [string(eltype(x[!, j])) for j in 1:ncols(x)] : fill(string(eltype(x)), ncols(x))
cell(x, i, j) = isdf(x) ? x[i, j] : ndims(x) == 1 ? x[i] : x[i, j]
column(x, j) = isdf(x) ? x[!, j] : ndims(x) == 1 ? x : view(x, :, j)
function fmt(v)
    v === missing && return "missing"
    v === nothing && return "nothing"
    s = v isa AbstractString ? String(v) : sprint(show, v; context=(:compact => true, :limit => true))
    length(s) > 200 ? first(s, 200) * "…" : s
end

function order(name, x, sortcol, asc, filt)
    key = (objectid(x), size(x), sortcol, asc, filt)
    c = get(CACHE, name, nothing)
    c !== nothing && c[1] == key && return c[2]
    rows = isdf(x) ? collect(1:size(x, 1)) : collect(axes(x, 1))
    if !isempty(filt)
        q = lowercase(filt)
        nc = ncols(x)
        rows = filter(i -> occursin(q, lowercase(string(i))) || any(j -> occursin(q, lowercase(fmt(cell(x, i, j)))), 1:nc), rows)
    end
    if 1 <= sortcol <= ncols(x)
        col = column(x, sortcol)
        vals = [col[i] for i in rows]
        p = try
            sortperm(vals; rev=!asc)
        catch
            sortperm(fmt.(vals); rev=!asc)
        end
        rows = rows[p]
    end
    CACHE[name] = (key, rows)
    rows
end

function slice(name::Symbol, start::Int, count::Int, sortcol::Int, asc::Bool, filt::String, fresh::Bool)
    fresh && delete!(CACHE, name)
    x = getfield(Main, name)
    rows = order(name, x, sortcol, asc, filt)
    nc = min(ncols(x), 500)
    sel = rows[start+1:min(start + count, length(rows))]
    emit(Dict("columns" => colnames(x)[1:nc], "dtypes" => coltypes(x)[1:nc], "index" => [string(i) for i in sel],
              "rows" => [[fmt(cell(x, i, j)) for j in 1:nc] for i in sel], "total" => length(rows),
              "nrows" => size(x, 1), "ncols" => ncols(x)))
end

function full(name::Symbol)
    x = getfield(Main, name)
    s = try
        sprint(show, MIME"text/plain"(), x; context=(:limit => true, :displaysize => (5000, 200)))
    catch e
        "<show falhou: $(sprint(showerror, e))>"
    end
    emit(Dict("type" => tname(x), "repr" => length(s) > 500_000 ? first(s, 500_000) : s, "truncated" => length(s) > 500_000))
end

end
