"use client";

/*
 * affectUI Pro – licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";

/*
 * Data Table – a database-style table that works like a small spreadsheet, in a single self-contained file.
 * Select a cell or a range, edit in place, copy and paste with Excel or Sheets, undo, sort, and check rows.
 * The styles are injected below, so no extra files are needed.
 */

export type DataColumn = {
  key: string;
  label: string;
  icon?: ReactNode;
  /** title: logo and name · tag: colored pill with a picker · link: underlined URL · number · text */
  type?: "title" | "tag" | "link" | "number" | "text";
  /** Column width, any CSS length */
  width?: string;
  /** false makes the column read only – edits, pastes and clears skip it */
  editable?: boolean;
  /** Choices for a tag column – defaults to the tags already in the column */
  options?: string[];
  /** Shows the values of a number column, e.g. (n) => `$${n}` – defaults to grouped digits */
  format?: (value: number) => string;
};

export type DataRow = {
  id: string;
  /** Small logo in front of the title cell */
  logo?: ReactNode;
  [key: string]: ReactNode;
};

export type TagTone = "blue" | "violet" | "pink" | "green" | "amber" | "gray";

export type DataTableProps = {
  title: string;
  /** Icon in front of the title */
  icon?: ReactNode;
  columns: DataColumn[];
  rows: DataRow[];
  /** Tag colors by tag text – falls back to blue */
  tagTones?: Record<string, TagTone>;
  /** false turns the table read only (selection and copy still work) */
  editable?: boolean;
  /** Called with all rows after every edit, paste, clear, delete, undo or redo */
  onRowsChange?: (rows: DataRow[]) => void;
  onSelectionChange?: (ids: string[]) => void;
  className?: string;
};

type Cell = { r: number; c: number };
type Sort = { key: string; dir: "asc" | "desc" } | null;

// NaN and Infinity read as empty – a cell never shows "NaN"
const text = (v: ReactNode) => (typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : "");
// Grouped digits with a real minus sign: 12,345,679 · 4.25 · −4,200 – cents only below 1,000
const short = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const whole = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const full = new Intl.NumberFormat("en-US", { maximumFractionDigits: 10 });
const minus = (s: string) => s.replace(/^-/, "\u2212");
const formatNumber = (n: number) => minus((Math.abs(n) >= 1000 ? whole : short).format(n));
const letter = (c: number) => String.fromCharCode(65 + (c % 26));
const isMac = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/** Reads typed or pasted text for a column: numbers accept commas, spaces and currency signs */
function parse(value: string, column: DataColumn): string | number {
  const v = value.trim();
  if (column.type !== "number") return v;
  if (v === "") return "";
  // A real minus sign (−) counts as a minus too
  const signed = v.replace(/\u2212/g, "-");
  const n = Number(signed.replace(/[^\d.,-]/g, "").replace(/,/g, ""));
  return Number.isFinite(n) ? n : v;
}

const NO_TONES: Record<string, TagTone> = {};

export function DataTable({
  title,
  icon,
  columns,
  rows: initialRows,
  tagTones = NO_TONES,
  editable = true,
  onRowsChange,
  onSelectionChange,
  className,
}: DataTableProps) {
  const [rows, setRowsState] = useState(initialRows);
  const history = useRef<{ past: DataRow[][]; future: DataRow[][] }>({ past: [], future: [] });
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [sort, setSort] = useState<Sort>(null);
  const [active, setActiveState] = useState<Cell | null>(null);
  const [anchor, setAnchorState] = useState<Cell | null>(null);
  // The latest selection, readable right away – key presses can arrive faster than React re-renders
  const sel = useRef<{ active: Cell | null; anchor: Cell | null }>({ active: null, anchor: null });
  const setActive = (cell: Cell | null) => {
    sel.current.active = cell;
    setActiveState(cell);
  };
  const setAnchor = (cell: Cell | null) => {
    sel.current.anchor = cell;
    setAnchorState(cell);
  };
  const [editing, setEditing] = useState<{ cell: Cell; value: string } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [, force] = useState(0);
  const gridRef = useRef<HTMLDivElement>(null);
  const morphRef = useSmoothHeight(gridRef);
  const added = useRef(0);

  // Rows as shown: sorted copy of the data, positions refer to this order
  const view = useMemo(() => {
    if (!sort) return rows;
    const col = columns.find((c) => c.key === sort.key);
    const dir = sort.dir === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const x = a[sort.key];
      const y = b[sort.key];
      if (text(x) === "") return 1;
      if (text(y) === "") return -1;
      if (col?.type === "number") return (Number(x) - Number(y)) * dir;
      return text(x).localeCompare(text(y), undefined, { numeric: true }) * dir;
    });
  }, [rows, sort, columns]);

  const canEdit = (c: number) => editable && columns[c]?.editable !== false;

  /** Every data change goes through here so it can be undone */
  const commitRows = (next: DataRow[]) => {
    history.current.past.push(rows);
    if (history.current.past.length > 100) history.current.past.shift();
    history.current.future = [];
    setRowsState(next);
    onRowsChange?.(next);
  };
  const undo = () => {
    const prev = history.current.past.pop();
    if (!prev) return;
    history.current.future.push(rows);
    setRowsState(prev);
    onRowsChange?.(prev);
  };
  const redo = () => {
    const next = history.current.future.pop();
    if (!next) return;
    history.current.past.push(rows);
    setRowsState(next);
    onRowsChange?.(next);
  };

  const range = useMemo(() => {
    if (!active) return null;
    const a = anchor ?? active;
    return {
      r1: Math.min(a.r, active.r),
      r2: Math.max(a.r, active.r),
      c1: Math.min(a.c, active.c),
      c2: Math.max(a.c, active.c),
    };
  }, [active, anchor]);

  /** Write values into a block of cells, starting at a cell – used by edit, paste and clear */
  const writeBlock = (start: Cell, matrix: string[][]) => {
    const updates = new Map<string, Record<string, string | number>>();
    matrix.forEach((line, dr) =>
      line.forEach((value, dc) => {
        const row = view[start.r + dr];
        const c = start.c + dc;
        const col = columns[c];
        if (!row || !col || !canEdit(c)) return;
        updates.set(row.id, { ...updates.get(row.id), [col.key]: parse(value, col) });
      }),
    );
    if (updates.size) commitRows(rows.map((row) => (updates.has(row.id) ? { ...row, ...updates.get(row.id) } : row)));
  };

  const select = (cell: Cell, extend = false) => {
    const r = Math.max(0, Math.min(view.length - 1, cell.r));
    const c = Math.max(0, Math.min(columns.length - 1, cell.c));
    if (!extend) setAnchor(null);
    else if (!sel.current.anchor) setAnchor(sel.current.active ?? { r, c });
    setActive({ r, c });
  };

  const startEdit = (cell: Cell, initial?: string) => {
    if (!canEdit(cell.c) || !view[cell.r]) return;
    setEditing({ cell, value: initial ?? text(view[cell.r][columns[cell.c].key]) });
  };
  const finishEdit = (save: boolean, move?: Cell, picked?: string) => {
    if (editing && save) {
      const value = picked ?? editing.value;
      const current = text(view[editing.cell.r]?.[columns[editing.cell.c].key]);
      if (value !== current) writeBlock(editing.cell, [[value]]);
    }
    setEditing(null);
    if (move) select(move);
    requestAnimationFrame(() => gridRef.current?.focus({ preventScroll: true }));
  };

  // Keep the active cell in view while moving with the keyboard
  useEffect(() => {
    if (!active) return;
    gridRef.current
      ?.querySelector(`[data-cell="${active.r}-${active.c}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);

  // A drag selection ends wherever the pointer is released
  useEffect(() => {
    if (!dragging) return;
    const stop = () => setDragging(false);
    window.addEventListener("pointerup", stop);
    return () => window.removeEventListener("pointerup", stop);
  }, [dragging]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (editing) return;
    const mod = isMac() ? e.metaKey : e.ctrlKey;
    if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault();
      return e.shiftKey ? redo() : undo();
    }
    if (mod && e.key.toLowerCase() === "y") {
      e.preventDefault();
      return redo();
    }
    if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      setAnchor({ r: 0, c: 0 });
      setActive({ r: view.length - 1, c: columns.length - 1 });
      return;
    }
    const current = sel.current.active;
    if (!current) {
      if (e.key.startsWith("Arrow") || e.key === "Enter") {
        e.preventDefault();
        select({ r: 0, c: 0 });
      }
      return;
    }
    const { r, c } = current;
    const jump = mod;
    const moves: Record<string, Cell> = {
      ArrowUp: { r: jump ? 0 : r - 1, c },
      ArrowDown: { r: jump ? view.length - 1 : r + 1, c },
      ArrowLeft: { r, c: jump ? 0 : c - 1 },
      ArrowRight: { r, c: jump ? columns.length - 1 : c + 1 },
      Home: { r: mod ? 0 : r, c: 0 },
      End: { r: mod ? view.length - 1 : r, c: columns.length - 1 },
    };
    if (moves[e.key]) {
      e.preventDefault();
      return select(moves[e.key], e.shiftKey);
    }
    if (e.key === "Tab") {
      e.preventDefault();
      return select({ r, c: c + (e.shiftKey ? -1 : 1) });
    }
    if (e.key === "Enter" || e.key === "F2") {
      e.preventDefault();
      return startEdit(current);
    }
    if (e.key === "Escape") return setAnchor(null);
    if ((e.key === "Delete" || e.key === "Backspace") && range) {
      e.preventDefault();
      const blank = Array.from({ length: range.r2 - range.r1 + 1 }, () =>
        Array.from({ length: range.c2 - range.c1 + 1 }, () => ""),
      );
      return writeBlock({ r: range.r1, c: range.c1 }, blank);
    }
    // Typing a character starts editing with it, like a spreadsheet
    if (e.key.length === 1 && !mod && !e.altKey && columns[c].type !== "tag") {
      e.preventDefault();
      startEdit(current, e.key);
    }
  };

  // Clipboard: tab separated values, the format Excel and Google Sheets use
  const rangeText = () => {
    if (!range) return "";
    return view
      .slice(range.r1, range.r2 + 1)
      .map((row) =>
        columns
          .slice(range.c1, range.c2 + 1)
          .map((col) => text(row[col.key]).replace(/[\t\n]/g, " "))
          .join("\t"),
      )
      .join("\n");
  };
  const onCopy = (e: ClipboardEvent) => {
    if (editing || !range) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", rangeText());
  };
  const onCut = (e: ClipboardEvent) => {
    if (editing || !range) return;
    onCopy(e);
    const blank = Array.from({ length: range.r2 - range.r1 + 1 }, () =>
      Array.from({ length: range.c2 - range.c1 + 1 }, () => ""),
    );
    writeBlock({ r: range.r1, c: range.c1 }, blank);
  };
  const onPaste = (e: ClipboardEvent) => {
    if (editing || !active) return;
    e.preventDefault();
    const raw = e.clipboardData.getData("text/plain").replace(/\r/g, "").replace(/\n$/, "");
    if (!raw) return;
    const matrix = raw.split("\n").map((line) => line.split("\t"));
    // One value pasted into a range fills the whole range
    if (matrix.length === 1 && matrix[0].length === 1 && range) {
      const fill = Array.from({ length: range.r2 - range.r1 + 1 }, () =>
        Array.from({ length: range.c2 - range.c1 + 1 }, () => matrix[0][0]),
      );
      return writeBlock({ r: range.r1, c: range.c1 }, fill);
    }
    writeBlock(range ? { r: range.r1, c: range.c1 } : active, matrix);
  };

  const toggleSort = (key: string) =>
    setSort((s) => (s?.key !== key ? { key, dir: "asc" } : s.dir === "asc" ? { key, dir: "desc" } : null));

  const updateChecked = (next: Set<string>) => {
    setChecked(next);
    onSelectionChange?.(rows.filter((r) => next.has(r.id)).map((r) => r.id));
  };
  const all = view.length > 0 && checked.size === view.length;
  const some = checked.size > 0 && !all;

  const addRow = () => {
    added.current += 1;
    const key = columns.find((c) => c.type === "title")?.key ?? columns[0].key;
    const row: DataRow = { id: `new-${added.current}`, [key]: "" };
    commitRows([...rows, row]);
    setSort(null);
    const cell = { r: rows.length, c: Math.max(0, columns.findIndex((c) => c.key === key)) };
    setActive(cell);
    setAnchor(null);
    setEditing({ cell, value: "" });
  };

  const deleteChecked = () => {
    commitRows(rows.filter((r) => !checked.has(r.id)));
    updateChecked(new Set());
    setActive(null);
    setAnchor(null);
  };

  const tagOptions = (col: DataColumn) =>
    col.options ?? [...new Set(rows.map((r) => text(r[col.key])).filter(Boolean))];

  // Footer summary: the active cell, or count and sum for a range – like the status bar of a spreadsheet
  const summary = (() => {
    if (!range || !active) return null;
    const cells = (range.r2 - range.r1 + 1) * (range.c2 - range.c1 + 1);
    if (cells === 1) return `${letter(active.c)}${active.r + 1}`;
    let filled = 0;
    let sum = 0;
    let numeric = false;
    for (let r = range.r1; r <= range.r2; r++)
      for (let c = range.c1; c <= range.c2; c++) {
        const v = view[r]?.[columns[c].key];
        if (text(v) !== "") filled++;
        if (columns[c].type === "number" && typeof v === "number") {
          numeric = true;
          sum += v;
        }
      }
    return `${filled.toLocaleString("en-US")} ${filled === 1 ? "value" : "values"}${numeric ? ` · Sum ${formatNumber(sum)}` : ""}`;
  })();

  // What a row can do – read through a ref, so rows that didn't change skip re-rendering (1,000 rows stay quick)
  const api = useRef<RowApi>(null!);
  api.current = {
    down: (e, r, c, isEditing) => {
      if (isEditing || e.button !== 0) return;
      if ((e.target as HTMLElement).closest("a")) return;
      e.preventDefault();
      gridRef.current?.focus({ preventScroll: true });
      if (editing) finishEdit(true);
      select({ r, c }, e.shiftKey);
      setDragging(true);
    },
    enter: (r, c) => {
      if (!dragging) return;
      if (!sel.current.anchor) setAnchor(sel.current.active);
      setActive({ r, c });
    },
    edit: (r, c) => startEdit({ r, c }),
    toggle: (id) => {
      const next = new Set(checked);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      updateChecked(next);
    },
    change: (value) => editing && setEditing({ cell: editing.cell, value }),
    done: (r, c, save, move, picked) =>
      finishEdit(save, move ? { r: r + (move === "down" ? 1 : 0), c: c + (move === "right" ? 1 : 0) } : undefined, picked),
    options: tagOptions,
  };
  const mod = isMac() ? "⌘" : "Ctrl";

  return (
    <>
      <style href="ui-data-table" precedence="default">
        {css}
      </style>
      <section className={["ui-dt", className].filter(Boolean).join(" ")} aria-label={title}>
        <header className="ui-dt__head">
          {icon && <span className="ui-dt__title-icon">{icon}</span>}
          <h3 className="ui-dt__title" title={title}>
            {title}
          </h3>
          {editable && (
            <div className="ui-dt__tools">
              <button
                type="button"
                className="ui-dt__tool"
                aria-label={`Undo (${mod} Z)`}
                title={`Undo · ${mod} Z`}
                disabled={!history.current.past.length}
                onClick={() => {
                  undo();
                  force((n) => n + 1);
                }}
              >
                <UndoIcon />
              </button>
              <button
                type="button"
                className="ui-dt__tool"
                aria-label={`Redo (${mod} Shift Z)`}
                title={`Redo · ${mod} ⇧ Z`}
                disabled={!history.current.future.length}
                onClick={() => {
                  redo();
                  force((n) => n + 1);
                }}
              >
                <RedoIcon />
              </button>
            </div>
          )}
        </header>

        <div className="ui-dt__card">
          <div className="ui-dt__morph" ref={morphRef}>
          <div
            ref={gridRef}
            className="ui-dt__scroll"
            role="grid"
            aria-label={title}
            aria-rowcount={view.length + 1}
            aria-multiselectable="true"
            tabIndex={0}
            onKeyDown={onKeyDown}
            onCopy={onCopy}
            onCut={onCut}
            onPaste={onPaste}
            data-dragging={dragging || undefined}
          >
            <table className="ui-dt__table" role="presentation">
              <colgroup>
                <col style={{ width: 44 }} />
                {columns.map((c) => (
                  <col key={c.key} style={c.width ? { width: c.width } : undefined} />
                ))}
              </colgroup>
              <thead>
                <tr role="row">
                  <th className="ui-dt__select" role="columnheader">
                    <Checkbox
                      checked={all}
                      mixed={some}
                      label="Select all rows"
                      onChange={() => updateChecked(all ? new Set() : new Set(view.map((r) => r.id)))}
                    />
                  </th>
                  {columns.map((col, c) => {
                    const dir = sort?.key === col.key ? sort.dir : null;
                    return (
                      <th
                        key={col.key}
                        role="columnheader"
                        aria-sort={dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none"}
                        data-type={col.type}
                        data-col-active={(range && c >= range.c1 && c <= range.c2) || undefined}
                      >
                        <button type="button" className="ui-dt__th" onClick={() => toggleSort(col.key)}>
                          {col.icon && <span className="ui-dt__col-icon">{col.icon}</span>}
                          <span className="ui-dt__th-label" title={col.label}>
                            {col.label}
                          </span>
                          <span className="ui-dt__sort" data-dir={dir ?? undefined} aria-hidden="true">
                            <SortIcon />
                          </span>
                        </button>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {view.map((row, r) => {
                  const inRows = !!range && r >= range.r1 && r <= range.r2;
                  const editsHere = editing?.cell.r === r;
                  return (
                    <Row
                      key={row.id}
                      row={row}
                      r={r}
                      columns={columns}
                      tones={tagTones}
                      editable={editable}
                      checked={checked.has(row.id)}
                      activeC={active?.r === r ? active.c : -1}
                      c1={inRows ? range.c1 : -1}
                      c2={inRows ? range.c2 : -1}
                      editC={editsHere ? editing.cell.c : -1}
                      editValue={editsHere ? editing.value : ""}
                      api={api}
                    />
                  );
                })}
              </tbody>
            </table>
            {view.length === 0 && <p className="ui-dt__empty">No rows yet</p>}
          </div>
          </div>
        </div>

        <footer className="ui-dt__foot">
          {checked.size > 0 ? (
            <div className="ui-dt__bulk" role="status">
              <span>{checked.size.toLocaleString("en-US")} selected</span>
              {editable && (
                <button type="button" className="ui-dt__add ui-dt__add--danger" onClick={deleteChecked}>
                  <TrashIcon />
                  Delete
                </button>
              )}
              <button type="button" className="ui-dt__add" onClick={() => updateChecked(new Set())}>
                Clear
              </button>
            </div>
          ) : editable ? (
            <button type="button" className="ui-dt__add" onClick={addRow}>
              <PlusIcon />
              Add row
            </button>
          ) : (
            <span />
          )}
          <span className="ui-dt__summary" aria-live="polite">
            {summary ?? (editable ? "Double-click a cell to edit" : "")}
          </span>
        </footer>
      </section>
    </>
  );
}

type RowApi = {
  down: (e: ReactPointerEvent, r: number, c: number, isEditing: boolean) => void;
  enter: (r: number, c: number) => void;
  edit: (r: number, c: number) => void;
  toggle: (id: string) => void;
  change: (value: string) => void;
  done: (r: number, c: number, save: boolean, move?: "down" | "right", picked?: string) => void;
  options: (col: DataColumn) => string[];
};

/** One row – only re-renders when its data, check, selection or edit changes */
const Row = memo(function Row({
  row,
  r,
  columns,
  tones,
  editable,
  checked,
  activeC,
  c1,
  c2,
  editC,
  editValue,
  api,
}: {
  row: DataRow;
  r: number;
  columns: DataColumn[];
  tones: Record<string, TagTone>;
  editable: boolean;
  checked: boolean;
  activeC: number;
  c1: number;
  c2: number;
  editC: number;
  editValue: string;
  api: RefObject<RowApi>;
}) {
  const titleKey = columns.find((x) => x.type === "title")?.key ?? columns[0].key;
  return (
    <tr role="row" data-selected={checked || undefined}>
      <td className="ui-dt__select" role="gridcell">
        <Checkbox checked={checked} label={`Select ${text(row[titleKey]) || "row"}`} onChange={() => api.current.toggle(row.id)} />
      </td>
      {columns.map((col, c) => {
        const isActive = activeC === c;
        const isEditing = editC === c;
        const inRange = c >= c1 && c <= c2;
        return (
          <td
            key={col.key}
            role="gridcell"
            data-cell={`${r}-${c}`}
            data-type={col.type}
            data-active={isActive || undefined}
            data-in-range={(inRange && !isActive) || undefined}
            data-editing={isEditing || undefined}
            aria-selected={inRange}
            aria-readonly={!(editable && col.editable !== false) || undefined}
            onPointerDown={(e) => api.current.down(e, r, c, isEditing)}
            onPointerEnter={() => api.current.enter(r, c)}
            onDoubleClick={() => api.current.edit(r, c)}
          >
            {isEditing ? (
              <Editor
                column={col}
                value={editValue}
                options={col.type === "tag" ? api.current.options(col) : undefined}
                onChange={(value) => api.current.change(value)}
                onDone={(save, move, picked) => api.current.done(r, c, save, move, picked)}
              />
            ) : (
              <Value column={col} row={row} tone={tones} />
            )}
          </td>
        );
      })}
    </tr>
  );
});

function Value({ column, row, tone }: { column: DataColumn; row: DataRow; tone: Record<string, TagTone> }) {
  const value = row[column.key];
  if (column.type === "title") {
    return (
      <span className="ui-dt__name">
        {row.logo ? <span className="ui-dt__logo">{row.logo}</span> : <span className="ui-dt__logo ui-dt__logo--empty" />}
        <span className="ui-dt__name-text" data-empty={text(value) === "" || undefined} dir="auto" title={text(value) || undefined}>
          {text(value) || "Untitled"}
        </span>
      </span>
    );
  }
  if (text(value) === "") return null;
  if (column.type === "tag") {
    return (
      <span className="ui-dt__tag" data-tone={tone[text(value)] ?? "blue"} dir="auto" title={text(value)}>
        {value}
      </span>
    );
  }
  if (column.type === "link") {
    const href = /^https?:\/\//.test(text(value)) ? text(value) : `https://${text(value)}`;
    return (
      <a className="ui-dt__link" href={href} target="_blank" rel="noreferrer" tabIndex={-1} title={href}>
        {text(value).replace(/^https?:\/\//, "")}
      </a>
    );
  }
  if (column.type === "number" && typeof value === "number") {
    // A custom format that throws falls back to the default
    let n: string;
    try {
      n = column.format ? String(column.format(value)) : formatNumber(value);
    } catch {
      n = formatNumber(value);
    }
    return (
      <span className="ui-dt__text" title={minus(full.format(value))}>
        {n}
      </span>
    );
  }
  return (
    <span className="ui-dt__text" dir="auto" title={text(value) || undefined}>
      {value}
    </span>
  );
}

/** In-place editor: a text field, or a list of choices for tag columns */
function Editor({
  column,
  value,
  options,
  onChange,
  onDone,
}: {
  column: DataColumn;
  value: string;
  options?: string[];
  onChange: (value: string) => void;
  onDone: (save: boolean, move?: "down" | "right", picked?: string) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    const end = el.value.length;
    el.setSelectionRange(end, end);
  }, []);

  if (options) return <TagPicker label={column.label} value={value} options={options} onChange={onChange} onDone={onDone} />;

  return (
    <input
      ref={ref}
      className="ui-dt__input"
      value={value}
      inputMode={column.type === "number" ? "decimal" : undefined}
      aria-label={column.label}
      onChange={(e) => onChange(e.target.value)}
      onBlur={() => onDone(true)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          onDone(true, "down");
        } else if (e.key === "Tab") {
          e.preventDefault();
          onDone(true, "right");
        } else if (e.key === "Escape") {
          e.preventDefault();
          onDone(false);
        }
      }}
    />
  );
}

/**
 * Tag choices for a cell. Drawn in a fixed layer lined up with the cell, so neither the scrolling table nor the
 * rounded card can cut it off – it may overlap the gray footer or anything below. Opens upwards when there's
 * no room below, follows the cell on scroll and resize.
 */
function TagPicker({
  label,
  value,
  options,
  onChange,
  onDone,
}: {
  label: string;
  value: string;
  options: string[];
  onChange: (value: string) => void;
  onDone: (save: boolean, move?: "down" | "right", picked?: string) => void;
}) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; width: number } | null>(null);

  useLayoutEffect(() => {
    const place = () => {
      const cell = anchorRef.current?.closest("td");
      const menu = menuRef.current;
      if (!cell || !menu) return;
      const box = cell.getBoundingClientRect();
      const height = menu.offsetHeight;
      const below = window.innerHeight - box.top - 4;
      const top = below >= height + 8 ? box.top + 4 : Math.max(8, box.bottom - 4 - height);
      setPos({ left: box.left + 6, top, width: Math.max(box.width - 12, 160) });
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, []);

  // A click anywhere else keeps the cell as it was
  useEffect(() => {
    const away = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) onDone(false);
    };
    window.addEventListener("pointerdown", away, true);
    return () => window.removeEventListener("pointerdown", away, true);
  }, [onDone]);

  return (
    <span ref={anchorRef} className="ui-dt__picker-anchor">
      <div
        ref={menuRef}
        className="ui-dt__picker"
        role="listbox"
        aria-label={label}
        style={pos ? { left: pos.left, top: pos.top, minWidth: pos.width } : { visibility: "hidden" }}
      >
        {options.map((o) => (
          <button
            key={o}
            type="button"
            role="option"
            aria-selected={o === value}
            className="ui-dt__option"
            autoFocus={o === value || (!value && o === options[0])}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => {
              onChange(o);
              onDone(true, undefined, o);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") onDone(false);
              const items = [...(e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
              const i = items.indexOf(e.currentTarget);
              if (e.key === "ArrowDown") items[Math.min(items.length - 1, i + 1)]?.focus();
              if (e.key === "ArrowUp") items[Math.max(0, i - 1)]?.focus();
              if (e.key.startsWith("Arrow")) e.preventDefault();
            }}
          >
            {o}
          </button>
        ))}
      </div>
    </span>
  );
}

function Checkbox({
  checked,
  mixed,
  label,
  onChange,
}: {
  checked: boolean;
  mixed?: boolean;
  label: string;
  onChange: () => void;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={mixed ? "mixed" : checked}
      aria-label={label}
      className="ui-dt__check"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={onChange}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true">
        {mixed ? <path d="M4.5 8h7" /> : <path d="m4.25 8.25 2.5 2.5 5-5.5" />}
      </svg>
    </button>
  );
}

/* ---------- Icons ---------- */

const PlusIcon = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
    <path d="M8 3v10M3 8h10" />
  </svg>
);
const TrashIcon = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" />
  </svg>
);
const UndoIcon = () => (
  <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5.5 3.5 2.5 6.5l3 3M2.5 6.5h7a4 4 0 0 1 0 8H7" />
  </svg>
);
const RedoIcon = () => (
  <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m10.5 3.5 3 3-3 3M13.5 6.5h-7a4 4 0 0 0 0 8H9" />
  </svg>
);
const SortIcon = () => (
  <svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M6 2.5v7M3.5 7l2.5 2.5L8.5 7" />
  </svg>
);

const col = (d: string) => (
  <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);
export const TextColumnIcon = () => col("M3 4h10M3 7h10M3 10h10M3 13h6");
export const TagColumnIcon = () => col("M3 3h4v4H3zM9 3h4v4H9zM3 9h4v4H3zM9 9h4v4H9z");
export const LinkColumnIcon = () => col("M6.5 9.5l3-3M7.25 4.75l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M8.75 11.25l-1 1a2.5 2.5 0 0 1-3.5-3.5l1-1");
export const NumberColumnIcon = () => col("M6 2.5 4.5 13.5M11.5 2.5 10 13.5M2.5 6h11M2 10.5h11");
export const DateColumnIcon = () => col("M3 4.5h10v9H3zM3 7.5h10M6 2.5v3M10 2.5v3");

/**
 * Lets a box glide to the height of its content instead of jumping: the outer box follows the inner one
 * with a height transition whenever the content grows or shrinks.
 */
function useSmoothHeight(inner: RefObject<HTMLElement | null>) {
  const outer = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const o = outer.current;
    const i = inner.current;
    if (!o || !i) return;
    const sync = () => {
      o.style.height = `${i.offsetHeight}px`;
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(i);
    // Transitions switch on after the first measurement, so the first render doesn't animate
    const frame = requestAnimationFrame(() => o.setAttribute("data-smooth", ""));
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [inner]);
  return outer;
}

/* ---------- Styles ---------- */

const css = /* css */ `
.ui-dt {
  --ui-dt-card: var(--aui-surface, #ffffff);
  --ui-dt-line: #ececec;
  --ui-dt-grid: #f0f0f0;
  --ui-dt-ink: var(--aui-ink, #171717);
  --ui-dt-text: var(--aui-ink, #404040);
  --ui-dt-muted: var(--aui-muted, #8f8f8f);
  --ui-dt-faint: var(--aui-placeholder, #b5b5b5);
  --ui-dt-hover: var(--aui-subtle, #fafafa);
  --ui-dt-selected: #f5f8ff;
  --ui-dt-accent: var(--aui-blue, #4fb0fe);
  --ui-dt-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  --ui-dt-range: color-mix(in srgb, var(--aui-blue, #0190fe) 7%, transparent);
  --ui-dt-tray: var(--aui-subtle, #f0f0f0);
  --ui-dt-accent-ink: var(--aui-blue, #4fb0fe);
  --ui-dt-border: var(--aui-border, #e5e5e5);
  --ui-dt-col-active: #fafbff;
  --ui-dt-th-hover: var(--aui-subtle, #f6f6f6);
  --ui-dt-active-blur: #a9d9ff;
  --ui-dt-edit: var(--aui-surface, #fff);
  --ui-dt-pop: var(--aui-overlay, #fff);
  --ui-dt-pop-ring: var(--aui-border, #e5e5e5);
  --ui-dt-option-hover: var(--aui-subtle, #f5f5f5);
  --ui-dt-check-bg: var(--aui-surface, #fff);
  --ui-dt-check-border: var(--aui-border-strong, #d4d4d4);
  --ui-dt-check-border-hover: #a3a3a3;
  --ui-dt-check-mark: var(--aui-on-primary, #fff);
  --ui-dt-underline: #d4d4d4;
  --ui-dt-wash: var(--aui-subtle, rgba(0, 0, 0, 0.05));
  --ui-dt-wash-soft: var(--aui-subtle, rgba(0, 0, 0, 0.04));
  --ui-dt-danger: var(--aui-red, #f04438);
  --ui-dt-danger-hover: var(--aui-red, #f04438);
  --ui-dt-danger-wash: color-mix(in srgb, var(--aui-red, #f04438) 8%, transparent);
  --ui-dt-card-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
  --ui-dt-pop-shadow: 0 10px 28px -8px rgba(0, 0, 0, 0.18);
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  /* Like the Chat Composer: a gray tray with the title, the white table card sits on top of it */
  background: var(--ui-dt-tray);
  /* The gray tray frames the white card on every side */
  padding: 6px;
  border-radius: calc(var(--aui-radius-lg, 16px) + 6px);
  font-family: var(--aui-font, "Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  color: var(--ui-dt-ink);
  -webkit-font-smoothing: antialiased;
}
.ui-dt *, .ui-dt *::before, .ui-dt *::after { box-sizing: border-box; }
.ui-dt button { margin: 0; font: inherit; color: inherit; cursor: pointer; }

.ui-dt__head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 10px 8px 18px;
  min-height: 46px;
}
.ui-dt__title {
  margin: 0;
  font-size: 15px;
  font-weight: 500;
  line-height: 22px;
  letter-spacing: -0.01em;
}
.ui-dt__title-icon { display: grid; }
.ui-dt__title-icon svg { width: 18px; height: 18px; }
.ui-dt__tools {
  display: flex;
  gap: 2px;
  margin-left: auto;
}
.ui-dt__tool {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: calc(var(--aui-radius-sm, 7px) + 1px);
  background: transparent;
  color: var(--ui-dt-text) !important;
  transition: background-color 140ms ease, opacity 140ms ease;
}
.ui-dt__tool:hover:not(:disabled) { background: var(--ui-dt-wash); }
.ui-dt__tool:disabled { opacity: 0.35; cursor: default; }
.ui-dt__tool:focus-visible { outline: 2px solid var(--ui-dt-focus); outline-offset: 2px; }

.ui-dt__card {
  overflow: hidden;
  background: var(--ui-dt-card);
  border: 1px solid var(--ui-dt-border);
  border-radius: var(--aui-radius-lg, 16px);
  box-shadow: var(--ui-dt-card-shadow);
}
.ui-dt__scroll {
  overflow-x: auto;
  scrollbar-width: thin;
  outline: none;
}
.ui-dt__scroll[data-dragging] { cursor: cell; user-select: none; }

.ui-dt__table {
  width: 100%;
  min-width: 640px;
  border-collapse: collapse;
  table-layout: fixed;
  font-size: 14px;
  line-height: 20px;
}
/* Every row is 44px high and the selection column 44px wide, so its cells are squares */
.ui-dt__table th,
.ui-dt__table td {
  position: relative;
  height: 44px;
  padding: 0 14px;
  border-top: 1px solid var(--aui-border, var(--ui-dt-grid));
  border-left: 1px solid var(--aui-border, var(--ui-dt-grid));
  text-align: left;
  vertical-align: middle;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ui-dt__table th:first-child,
.ui-dt__table td:first-child { border-left: 0; }
.ui-dt__table th {
  padding: 0 6px;
  font-weight: 450;
  color: var(--ui-dt-muted);
  border-top: 0;
  transition: background-color 140ms ease;
}
.ui-dt__table th[data-col-active] { background: var(--ui-dt-col-active); }
.ui-dt__th {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 32px;
  padding: 0 8px;
  border: 0;
  border-radius: calc(var(--aui-radius-sm, 7px) + 1px);
  background: transparent;
  color: inherit !important;
  text-align: left;
  transition: background-color 140ms ease, color 140ms ease;
}
.ui-dt__th:hover { background: var(--ui-dt-th-hover); color: var(--ui-dt-text) !important; }
.ui-dt__th:focus-visible { outline: 2px solid var(--ui-dt-focus); outline-offset: -2px; }
.ui-dt__th-label { overflow: hidden; text-overflow: ellipsis; }
.ui-dt__col-icon { display: grid; color: var(--ui-dt-faint); }
.ui-dt__sort {
  display: grid;
  margin-left: auto;
  color: var(--ui-dt-faint);
  opacity: 0;
  transition: opacity 140ms ease, transform 220ms var(--aui-ease, cubic-bezier(0.22, 1, 0.36, 1));
}
.ui-dt__th:hover .ui-dt__sort { opacity: 1; }
.ui-dt__sort[data-dir] { opacity: 1; color: var(--ui-dt-accent-ink); }
.ui-dt__sort[data-dir="asc"] { transform: rotate(180deg); }

/* Selection column: one checkbox per row, centered */
.ui-dt__table .ui-dt__select { padding: 0; text-align: center; }
.ui-dt__select .ui-dt__check { margin: 0 auto; }

.ui-dt__table tbody tr { transition: background-color 140ms ease; }
.ui-dt__table tbody tr:hover { background: var(--ui-dt-hover); }
.ui-dt__table tbody tr[data-selected] { background: var(--ui-dt-selected); }

/* Cell selection: a blue frame on the active cell, a soft tint on the rest of the range */
.ui-dt__table td[data-cell] { cursor: cell; }
.ui-dt__table td[data-in-range] { background: var(--ui-dt-range); }
.ui-dt__table td[data-active]::after {
  content: "";
  position: absolute;
  inset: 0;
  border: 2px solid var(--ui-dt-accent);
  border-radius: 3px;
  pointer-events: none;
}
.ui-dt__scroll:not(:focus-within) td[data-active]::after { border-color: var(--ui-dt-active-blur); }
.ui-dt__table td[data-editing] {
  padding: 0;
  overflow: visible;
  background: var(--ui-dt-edit);
}

.ui-dt__input {
  width: 100%;
  height: 100%;
  padding: 0 14px;
  border: 0;
  outline: none;
  background: transparent;
  font: inherit;
  color: var(--ui-dt-ink);
}
.ui-dt__table td[data-type="number"] .ui-dt__input { font-variant-numeric: tabular-nums; }

/* Tag picker: a fixed layer lined up with the cell, above the card and the gray footer */
.ui-dt__picker-anchor { display: block; }
.ui-dt__picker {
  position: fixed;
  z-index: 50;
  display: grid;
  gap: 2px;
  padding: 4px;
  border-radius: calc(var(--aui-radius-lg, 16px) - 4px);
  background: var(--ui-dt-pop);
  box-shadow: var(--aui-shadow-popover, 0 0 0 1px var(--ui-dt-pop-ring), var(--ui-dt-pop-shadow));
  animation: ui-dt-drop 180ms var(--aui-ease, cubic-bezier(0.22, 1, 0.36, 1));
}
.ui-dt__option {
  height: 30px;
  padding: 0 10px;
  border: 0;
  border-radius: calc(var(--aui-radius-sm, 7px) + 1px);
  background: transparent;
  font-size: 13px !important;
  text-align: left;
  color: var(--ui-dt-text) !important;
}
.ui-dt__option:hover,
.ui-dt__option:focus-visible { background: var(--ui-dt-option-hover); outline: none; }
.ui-dt__option[aria-selected="true"] { color: var(--ui-dt-accent-ink) !important; font-weight: 500; }

.ui-dt__name {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.ui-dt__name-text { overflow: hidden; text-overflow: ellipsis; color: var(--ui-dt-ink); }
.ui-dt__name-text[data-empty] { color: var(--ui-dt-faint); }
.ui-dt__logo {
  display: grid;
  place-items: center;
  flex: none;
  width: 18px;
  height: 18px;
}
.ui-dt__logo svg { width: 100%; height: 100%; }
.ui-dt__logo--empty { border-radius: 5px; background: var(--ui-dt-grid); }

.ui-dt__check {
  display: grid;
  place-items: center;
  flex: none;
  width: 16px;
  height: 16px;
  padding: 0;
  border: 1px solid var(--ui-dt-check-border);
  border-radius: 5px;
  background: var(--ui-dt-check-bg);
  transition: background-color 140ms ease, border-color 140ms ease;
}
.ui-dt__check:hover { border-color: var(--ui-dt-check-border-hover); }
.ui-dt__check:focus-visible { outline: 2px solid var(--ui-dt-focus); outline-offset: 2px; }
.ui-dt__check svg {
  width: 12px;
  height: 12px;
  fill: none;
  stroke: var(--ui-dt-check-mark);
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
  opacity: 0;
  transform: scale(0.6);
  transition: opacity 140ms ease, transform 220ms cubic-bezier(0.34, 1.56, 0.64, 1);
}
.ui-dt__check[aria-checked="true"],
.ui-dt__check[aria-checked="mixed"] { background: var(--aui-primary, var(--ui-dt-ink)); border-color: var(--aui-primary, var(--ui-dt-ink)); }
.ui-dt__check[aria-checked="true"] svg,
.ui-dt__check[aria-checked="mixed"] svg { opacity: 1; transform: none; }

/* Tags: soft fill with a hairline in the same hue */
.ui-dt__tag {
  display: inline-block;
  max-width: 100%;
  padding: 2px 9px;
  border-radius: var(--aui-radius-sm, 7px);
  font-size: 13px;
  font-weight: 450;
  line-height: 20px;
  overflow: hidden;
  text-overflow: ellipsis;
  vertical-align: middle;
}
.ui-dt__tag[data-tone="blue"] { background: #eef7ff; color: var(--aui-blue, #4fb0fe); box-shadow: inset 0 0 0 1px #dcefff; }
.ui-dt__tag[data-tone="violet"] { background: #f4f0ff; color: var(--aui-purple, #a651f0); box-shadow: inset 0 0 0 1px #eee3fb; }
.ui-dt__tag[data-tone="pink"] { background: #fff0f6; color: #c21f78; box-shadow: inset 0 0 0 1px #fce1f0; }
.ui-dt__tag[data-tone="green"] { background: #eef9f3; color: var(--aui-success, #1e8a4f); box-shadow: inset 0 0 0 1px #d7f0e1; }
.ui-dt__tag[data-tone="amber"] { background: #fff4e8; color: var(--aui-warning, #b25e00); box-shadow: inset 0 0 0 1px #f8eecd; }
.ui-dt__tag[data-tone="gray"] { background: #f5f5f5; color: #525252; box-shadow: inset 0 0 0 1px #ebebeb; }

.ui-dt__link {
  color: var(--ui-dt-text);
  text-decoration: underline;
  text-decoration-color: var(--ui-dt-underline);
  text-underline-offset: 3px;
  transition: text-decoration-color 140ms ease, color 140ms ease;
}
.ui-dt__link:hover { color: var(--ui-dt-ink); text-decoration-color: currentColor; }
.ui-dt__text { color: var(--ui-dt-text); font-variant-numeric: tabular-nums; }
.ui-dt__empty {
  margin: 0;
  padding: 24px;
  font-size: 14px;
  text-align: center;
  color: var(--ui-dt-muted);
}

/* Gray extension under the card: add row or bulk actions on the left, the selection summary on the right */
.ui-dt__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 44px;
  padding: 6px 16px 7px 8px;
}
.ui-dt__bulk {
  display: flex;
  align-items: center;
  gap: 4px;
  padding-left: 10px;
  font-size: 14px;
  font-weight: 500;
}
.ui-dt__bulk > span { margin-right: 6px; }
.ui-dt__add {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 30px;
  padding: 0 10px;
  border: 0;
  border-radius: calc(var(--aui-radius-sm, 7px) + 1px);
  background: none;
  font-size: 14px;
  color: var(--ui-dt-muted) !important;
  transition: background-color 140ms ease, color 140ms ease;
}
.ui-dt__add:hover { background: var(--ui-dt-wash-soft); color: var(--ui-dt-ink) !important; }
.ui-dt__add--danger { color: var(--ui-dt-danger) !important; }
.ui-dt__add--danger:hover { background: var(--ui-dt-danger-wash); color: var(--ui-dt-danger-hover) !important; }
.ui-dt__add:focus-visible { outline: 2px solid var(--ui-dt-focus); outline-offset: 2px; }
.ui-dt__summary {
  overflow: hidden;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--ui-dt-muted);
}

@keyframes ui-dt-drop {
  from { opacity: 0; transform: translateY(-4px) scale(0.98); }
}

@media (prefers-reduced-motion: reduce) {
  .ui-dt__table tbody tr, .ui-dt__check, .ui-dt__check svg, .ui-dt__sort { transition: none; }
  .ui-dt__picker { animation: none; }
}

/* Height changes glide instead of jumping */
.ui-dt__morph { overflow: hidden; }
.ui-dt__morph[data-smooth] { transition: height 380ms var(--aui-ease, cubic-bezier(0.22, 1, 0.36, 1)); }
@media (prefers-reduced-motion: reduce) { .ui-dt__morph[data-smooth] { transition: none; } }

/* Dark mode: follows a .dark class or data-theme="dark" on any ancestor, e.g. <html>.
   The fixed tag picker stays inside .ui-dt in the DOM, so it inherits these values too. */

/* Text fields: no focus box while typing – also against global :focus-visible rules of the host page */
.ui-dt input:not([type="checkbox"]):not([type="radio"]):focus-visible,
.ui-dt textarea:focus-visible,
.ui-dt [contenteditable]:focus-visible { outline: none; }
:where(.dark, [data-theme="dark"]) .ui-dt {
  --ui-dt-focus: var(--aui-focus, rgba(77, 141, 255, 0.8));
  --ui-dt-card: var(--aui-surface, #232326);
  --ui-dt-line: rgba(255, 255, 255, 0.08);
  --ui-dt-grid: rgba(255, 255, 255, 0.07);
  --ui-dt-ink: var(--aui-ink, #ededed);
  --ui-dt-text: var(--aui-ink, #c4c4c4);
  --ui-dt-muted: var(--aui-muted, #8f8f8f);
  --ui-dt-faint: var(--aui-placeholder, #6b6b70);
  --ui-dt-hover: var(--aui-subtle, rgba(255, 255, 255, 0.03));
  --ui-dt-selected: color-mix(in srgb, var(--aui-blue, #4fb0fe) 12%, transparent);
  --ui-dt-range: color-mix(in srgb, var(--aui-blue, #4fb0fe) 16%, transparent);
  --ui-dt-tray: var(--aui-subtle, #161618);
  --ui-dt-accent-ink: var(--aui-info, #4fb0fe);
  --ui-dt-border: var(--aui-border, rgba(255, 255, 255, 0.08));
  --ui-dt-col-active: color-mix(in srgb, var(--aui-blue, #4fb0fe) 8%, transparent);
  --ui-dt-th-hover: var(--aui-subtle, rgba(255, 255, 255, 0.06));
  --ui-dt-active-blur: color-mix(in srgb, var(--aui-blue, #4fb0fe) 55%, transparent);
  --ui-dt-edit: var(--aui-surface, #2a2a2d);
  --ui-dt-pop: var(--aui-overlay, #2a2a2d);
  --ui-dt-pop-ring: var(--aui-border, rgba(255, 255, 255, 0.1));
  --ui-dt-option-hover: var(--aui-subtle, #313135);
  --ui-dt-check-bg: var(--aui-surface, #2a2a2d);
  --ui-dt-check-border: var(--aui-border-strong, rgba(255, 255, 255, 0.2));
  --ui-dt-check-border-hover: rgba(255, 255, 255, 0.36);
  --ui-dt-check-mark: var(--aui-on-primary, #121213);
  --ui-dt-underline: rgba(255, 255, 255, 0.22);
  --ui-dt-wash: var(--aui-subtle, rgba(255, 255, 255, 0.06));
  --ui-dt-wash-soft: var(--aui-subtle, rgba(255, 255, 255, 0.06));
  --ui-dt-danger: var(--aui-red, #ff6b5f);
  --ui-dt-danger-hover: var(--aui-danger, #ff8a7a);
  --ui-dt-danger-wash: color-mix(in srgb, var(--aui-red, #ff6b5f) 14%, transparent);
  --ui-dt-card-shadow: 0 1px 2px rgba(0, 0, 0, 0.4);
  --ui-dt-pop-shadow: 0 12px 30px -8px rgba(0, 0, 0, 0.55);
}
:where(.dark, [data-theme="dark"]) .ui-dt__tag[data-tone="blue"] { background: color-mix(in srgb, var(--aui-blue, #4fb0fe) 16%, transparent); color: #8bcbfe; box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--aui-blue, #4fb0fe) 28%, transparent); }
:where(.dark, [data-theme="dark"]) .ui-dt__tag[data-tone="violet"] { background: color-mix(in srgb, var(--aui-purple, #b98af0) 18%, transparent); color: var(--aui-purple, #b98af0); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--aui-purple, #b98af0) 30%, transparent); }
:where(.dark, [data-theme="dark"]) .ui-dt__tag[data-tone="pink"] { background: color-mix(in srgb, var(--aui-pink, #f06db5) 16%, transparent); color: var(--aui-pink, #f06db5); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--aui-pink, #f06db5) 28%, transparent); }
:where(.dark, [data-theme="dark"]) .ui-dt__tag[data-tone="green"] { background: color-mix(in srgb, var(--aui-green, #7dcf9f) 14%, transparent); color: var(--aui-green, #5fc88a); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--aui-green, #7dcf9f) 26%, transparent); }
:where(.dark, [data-theme="dark"]) .ui-dt__tag[data-tone="amber"] { background: color-mix(in srgb, var(--aui-amber, #e6c24d) 14%, transparent); color: var(--aui-amber, #e6c24d); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--aui-amber, #e6c24d) 26%, transparent); }
:where(.dark, [data-theme="dark"]) .ui-dt__tag[data-tone="gray"] { background: #2a2a2d; color: #c4c4c4; box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.08); }
`;
