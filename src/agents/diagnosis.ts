export type Diagnosis = {
  testId: string;
  cause: 'time' | 'order' | 'race' | 'unknown';
  bugIsIn: 'test' | 'app';
  evidence: string[];
  howToForceIt: string;
  userImpact: string;
  confidence: 'low' | 'medium' | 'high';
};

export function parseDiagnosis(value: unknown, testId: string): Diagnosis {
  if (!value || typeof value !== 'object') throw new Error('Missing or invalid diagnosis');
  const d = value as Diagnosis;
  if (d.testId !== testId) throw new Error('Diagnosis testId does not match the selected Scout test');
  if (!['time', 'order', 'race', 'unknown'].includes(d.cause) || !['test', 'app'].includes(d.bugIsIn)
    || !['low', 'medium', 'high'].includes(d.confidence) || !Array.isArray(d.evidence)
    || !d.evidence.every((entry) => typeof entry === 'string')
    || typeof d.howToForceIt !== 'string' || typeof d.userImpact !== 'string') throw new Error('Invalid diagnosis shape');
  // Explicit projection: do not pass arbitrary fields from the input file to the worker.
  return { testId, cause: d.cause, bugIsIn: d.bugIsIn, evidence: d.evidence, howToForceIt: d.howToForceIt,
    userImpact: d.userImpact, confidence: d.confidence };
}
