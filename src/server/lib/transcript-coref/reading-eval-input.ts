import { compileAffixConfig, compilePersonLabels, isPersonLabel } from "./affix-config";
import { isListedReferringExpression, normalizeName } from "./normalize-name";

/** 比較対象の 1 件。baselineReading は入力に書いてあった既存の読み。 */
export type ReadingEvalItem = {
  name: string;
  label: string | null;
  baselineReading: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function baselineOf(record: Record<string, unknown>): string | null {
  return optionalText(record.miniReading) ?? optionalText(record.reading);
}

function itemFromRecord(value: unknown): ReadingEvalItem | null {
  if (!isRecord(value)) return null;
  const name = optionalText(value.name);
  if (!name) return null;
  const label = optionalText(value.label) ?? optionalText(value.type);
  return { name, label, baselineReading: baselineOf(value) };
}

function dedupe(items: readonly ReadingEvalItem[]): ReadingEvalItem[] {
  const seen = new Set<string>();
  const unique: ReadingEvalItem[] = [];
  for (const item of items) {
    if (seen.has(item.name)) continue;
    seen.add(item.name);
    unique.push(item);
  }
  return unique;
}

function itemsFromRecords(values: readonly unknown[]): ReadingEvalItem[] {
  const items: ReadingEvalItem[] = [];
  for (const value of values) {
    const item = itemFromRecord(value);
    if (item) items.push(item);
  }
  return dedupe(items);
}

/**
 * 保存済みグラフからは、本番の読み推定と同じ人物相当のノードだけを取る。
 * 既に reading があっても比較元として残す。配列入力はこの絞り込みをしない。
 */
function itemsFromGraph(graph: Record<string, unknown>): ReadingEvalItem[] {
  if (!Array.isArray(graph.nodes)) {
    throw new Error("sourceGraph.nodes が配列ではありません");
  }
  const compiled = compileAffixConfig();
  const personLabels = compilePersonLabels();
  const items: ReadingEvalItem[] = [];
  for (const node of graph.nodes) {
    if (!isRecord(node)) continue;
    const name = optionalText(node.name);
    if (!name) continue;
    const label = optionalText(node.label) ?? optionalText(node.type);
    if (label) {
      if (!isPersonLabel(label, personLabels)) continue;
    } else if (isListedReferringExpression(name, compiled) || normalizeName(name, compiled).key.length < 2) {
      continue;
    }
    const properties = isRecord(node.properties) ? node.properties : undefined;
    items.push({
      name,
      label,
      baselineReading: properties ? optionalText(properties.reading) : null,
    });
  }
  return dedupe(items);
}

function graphFrom(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  if (isRecord(value.sourceGraph)) return value.sourceGraph;
  if (isRecord(value.plainTextGraph)) return value.plainTextGraph;
  if (isRecord(value.plainTextOverlay)) return graphFrom(value.plainTextOverlay);
  return null;
}

/**
 * 検証入力を名前の列にする。
 * 受け付ける形は、トップレベルの配列、`names` 配列、保存済み抽出の sourceGraph。
 */
export function parseReadingEvalInput(value: unknown): ReadingEvalItem[] {
  if (Array.isArray(value)) return itemsFromRecords(value);
  if (!isRecord(value)) {
    throw new Error("入力は JSON の配列かオブジェクトである必要があります");
  }
  if (Array.isArray(value.names)) return itemsFromRecords(value.names);
  const graph = graphFrom(value);
  if (graph) return itemsFromGraph(graph);
  throw new Error(
    "入力は名前の配列、names を持つオブジェクト、または sourceGraph を持つオブジェクトである必要があります",
  );
}
