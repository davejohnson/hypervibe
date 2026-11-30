/** Existing specs and installed workflows keep their release policy until the project records a role. */
export function isProductionEnvironment(name: string, production?: boolean): boolean {
  return production ?? name.toLowerCase().includes('prod');
}

const previewName = /(?:^|[^a-z0-9])(?:pre[-_]?prod(?:uction)?|non[-_]?prod(?:uction)?|stag(?:e|ing)|dev(?:elopment)?|test(?:ing)?|preview|review|pr|sandbox|demo|local|qa|uat)(?:$|[^a-z0-9])/i;

/** The agent records a more specific purpose when the request or repository supplies it. */
export function newEnvironmentIsProduction(name: string): boolean {
  return !previewName.test(name);
}
