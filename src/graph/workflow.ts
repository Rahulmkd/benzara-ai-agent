import { randomUUID } from "node:crypto";
import { END, START, StateGraph } from "@langchain/langgraph";
import { createPipelineNodes } from "./nodes.js";
import type { GraphDependencies, PipelineCliOptions } from "./graph-types.js";
import { type PipelineState, PipelineStateAnnotation } from "./state.js";

function routeAfterLoad(state: PipelineState): "inspectData" | "exportReports" {
  return state.workbook ? "inspectData" : "exportReports";
}

function routeAfterClean(state: PipelineState): "productContent"[] | ["productContent", "salesAnalysis"] | "exportReports" {
  if (state.processingStatus === "FAILED" || (state.vendorRecords.length === 0 && state.salesRecords.length === 0)) {
    return "exportReports";
  }
  return ["productContent", "salesAnalysis"];
}

function routeAfterContent(state: PipelineState): "lifestyleImage" | "competitorResearch" {
  return state.options.skipImages ? "competitorResearch" : "lifestyleImage";
}

/**
 * Builds and compiles the LangGraph.js StateGraph workflow connecting ingestion,
 * inspection, cleaning, parallel vendor/sales branches, validation, and export.
 */
export function buildPipelineGraph(deps: GraphDependencies = {}) {
  const nodes = createPipelineNodes(deps);

  const workflow = new StateGraph(PipelineStateAnnotation)
    .addNode("loadWorkbook", nodes.loadWorkbook)
    .addNode("inspectData", nodes.inspectData)
    .addNode("cleanAndValidate", nodes.cleanAndValidate)
    .addNode("productContent", nodes.productContent)
    .addNode("lifestyleImage", nodes.lifestyleImage)
    .addNode("competitorResearch", nodes.competitorResearch)
    .addNode("salesAnalysis", nodes.salesAnalysis)
    .addNode("validateOutputs", nodes.validateOutputs)
    .addNode("exportReports", nodes.exportReports)
    .addEdge(START, "loadWorkbook")
    .addConditionalEdges("loadWorkbook", routeAfterLoad, {
      inspectData: "inspectData",
      exportReports: "exportReports",
    })
    .addEdge("inspectData", "cleanAndValidate")
    .addConditionalEdges("cleanAndValidate", routeAfterClean, {
      productContent: "productContent",
      salesAnalysis: "salesAnalysis",
      exportReports: "exportReports",
    })
    .addConditionalEdges("productContent", routeAfterContent, {
      lifestyleImage: "lifestyleImage",
      competitorResearch: "competitorResearch",
    })
    .addEdge("lifestyleImage", "competitorResearch")
    .addEdge(["competitorResearch", "salesAnalysis"], "validateOutputs")
    .addEdge("validateOutputs", "exportReports")
    .addEdge("exportReports", END);

  return workflow.compile();
}

/**
 * Executes the complete Benzara AI Agent LangGraph workflow from a single entry call.
 */
export async function runPipelineWorkflow(
  options: PipelineCliOptions,
  deps: GraphDependencies = {},
): Promise<PipelineState> {
  const compiledGraph = buildPipelineGraph(deps);

  return compiledGraph.invoke({
    runId: randomUUID(),
    startedAt: new Date().toISOString(),
    options,
    processingStatus: "RUNNING",
  });
}
