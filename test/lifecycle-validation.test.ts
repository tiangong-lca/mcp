import './helpers/backend-env.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { format } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { regCrudTool } from '../src/tools/db_crud.js';
import { prepareLifecycleModelFile } from '../src/tools/life_cycle_model_file_tools.js';
import { connectInMemory } from './helpers/mcp-client.js';

const invalidLifecycleModel = {
  lifeCycleModelDataSet: {
    lifeCycleModelInformation: {
      dataSetInformation: {
        'common:UUID': '12345678-1234-4234-8234-123456789abc',
      },
      technology: {
        processes: {
          processInstance: [],
        },
      },
    },
    administrativeInformation: {
      publicationAndOwnership: {
        'common:dataSetVersion': '01.00.000',
      },
    },
  },
};

describe('LifecycleModel SDK 0.2 fail-closed validation', () => {
  it('returns normalized validationIssues before any Supabase process lookup', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount += 1;
      throw new Error('network must remain unreachable for invalid LifecycleModel input');
    };

    try {
      await assert.rejects(
        prepareLifecycleModelFile({ payload: invalidLifecycleModel }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.name, 'TidasValidationError');
          const envelope = JSON.parse(error.message) as {
            code: string;
            entityType: string;
            validationIssues: Array<{
              code: string;
              path: Array<string | number>;
              severity: string;
            }>;
          };
          assert.equal(envelope.code, 'TIDAS_VALIDATION_FAILED');
          assert.equal(envelope.entityType, 'lifeCycleModel');
          assert.ok(envelope.validationIssues.length > 0);
          for (const issue of envelope.validationIssues) {
            assert.equal(typeof issue.code, 'string');
            assert.ok(Array.isArray(issue.path));
            assert.match(issue.severity, /^(?:error|warning|info)$/u);
          }
          return true;
        },
      );
      assert.equal(fetchCount, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('validates insert and update before a direct access token can perform REST requests', async () => {
    const originalFetch = globalThis.fetch;
    const originalConsoleError = console.error;
    const logs: string[] = [];
    console.error = (...values) => {
      logs.push(format(...values));
    };
    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount += 1;
      throw new Error('network must remain unreachable for invalid lifecycle writes');
    };
    const id = '12345678-1234-4234-8234-123456789abc';
    const version = '01.00.000';
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const accessToken = [
      encode({ alg: 'HS256', typ: 'JWT' }),
      encode({
        sub: 'fake-user',
        role: 'authenticated',
        exp: Math.floor(Date.now() / 1000) + 3_600,
      }),
      Buffer.from('fake-signature').toString('base64url'),
    ].join('.');
    const server = new McpServer({ name: 'invalid-lifecycle-write-test', version: '1.0.0' });
    regCrudTool(server, accessToken);
    const connection = await connectInMemory(server);

    try {
      for (const operation of ['insert', 'update'] as const) {
        const result = (await connection.client.callTool({
          name: 'Database_CRUD_Tool',
          arguments: {
            operation,
            table: 'lifecyclemodels',
            id,
            version,
            jsonOrdered: invalidLifecycleModel,
          },
        })) as {
          content: Array<{ type: string; text?: string }>;
          isError?: boolean;
        };
        assert.equal(result.isError, true, operation);
        const text = result.content.find((item) => item.type === 'text')?.text;
        if (typeof text !== 'string') {
          assert.fail(`Expected a text error envelope for ${operation}.`);
        }
        const envelope = JSON.parse(text) as {
          code: string;
          entityType: string;
          validationIssues: Array<{ code: string; path: unknown[]; severity: string }>;
        };
        assert.equal(envelope.code, 'TIDAS_VALIDATION_FAILED', operation);
        assert.equal(envelope.entityType, 'lifeCycleModel', operation);
        assert.ok(envelope.validationIssues.length > 0, operation);
      }
      assert.equal(fetchCount, 0);
      const renderedLogs = logs.join('\n');
      assert.match(renderedLogs, /DATABASE_CRUD_FAILED/u);
      assert.match(renderedLogs, /validation/u);
      assert.doesNotMatch(renderedLogs, /fake-refresh-token/u);
      assert.doesNotMatch(renderedLogs, /TidasValidationError|at .*\.(?:ts|js):\d+/u);
    } finally {
      globalThis.fetch = originalFetch;
      console.error = originalConsoleError;
      await connection.close();
    }
  });

  it('derives jsonTg nodes, ports, edges, and submodels for a valid 2-process lifecycle model', async () => {
    const modelUuid = '12345678-1234-4234-8234-123456789abc';
    const upstreamProcessUuid = '22345678-1234-4234-8234-123456789abc';
    const downstreamProcessUuid = '32345678-1234-4234-8234-123456789abc';
    const intermediateFlowUuid = '42345678-1234-4234-8234-123456789abc';
    const finalProductFlowUuid = '52345678-1234-4234-8234-123456789abc';
    const resultingProcessUuid = '62345678-1234-4234-8234-123456789abc';
    const complianceSourceUuid = '72345678-1234-4234-8234-123456789abc';
    const contactUuid = '82345678-1234-4234-8234-123456789abc';
    const formatSourceUuid = '92345678-1234-4234-8234-123456789abc';
    const version = '01.00.000';

    const ref = (type: string, id: string, text = 'Ref') => ({
      '@type': type,
      '@refObjectId': id,
      '@version': version,
      '@uri': `../${id}.xml`,
      'common:shortDescription': [{ '@xml:lang': 'en', '#text': text }],
    });

    const validTwoProcessModel = {
      lifeCycleModelDataSet: {
        '@xmlns': 'http://eplca.jrc.ec.europa.eu/ILCD/LifeCycleModel/2017',
        '@xmlns:acme': 'http://acme.com/custom',
        '@xmlns:common': 'http://lca.jrc.it/ILCD/Common',
        '@xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
        '@locations': '../ILCDLocations.xml',
        '@version': '1.1',
        '@xsi:schemaLocation':
          'http://eplca.jrc.ec.europa.eu/ILCD/LifeCycleModel/2017 ../../schemas/ILCD_LifeCycleModelDataSet.xsd',
        lifeCycleModelInformation: {
          dataSetInformation: {
            'common:UUID': modelUuid,
            name: {
              baseName: [{ '@xml:lang': 'en', '#text': 'Two-process steel model' }],
              treatmentStandardsRoutes: [{ '@xml:lang': 'en', '#text': 'Standard route' }],
              mixAndLocationTypes: [{ '@xml:lang': 'en', '#text': 'Production mix' }],
            },
            classificationInformation: {
              'common:classification': {
                'common:class': [{ '@level': '0', '@classId': 'C', '#text': 'Manufacturing' }],
              },
            },
            referenceToResultingProcess: ref(
              'process data set',
              resultingProcessUuid,
              'Resulting steel assembly',
            ),
          },
          quantitativeReference: { referenceToReferenceProcess: 1 },
          technology: {
            processes: {
              processInstance: [
                {
                  '@dataSetInternalID': '0',
                  '@multiplicationFactor': '2.5',
                  referenceToProcess: ref(
                    'process data set',
                    upstreamProcessUuid,
                    'Pig iron production',
                  ),
                  connections: {
                    outputExchange: {
                      '@flowUUID': intermediateFlowUuid,
                      '@version': version,
                      downstreamProcess: {
                        '@id': '1',
                        '@flowUUID': intermediateFlowUuid,
                        '@version': version,
                      },
                    },
                  },
                },
                {
                  '@dataSetInternalID': '1',
                  '@multiplicationFactor': '1',
                  referenceToProcess: ref(
                    'process data set',
                    downstreamProcessUuid,
                    'Steel rolling',
                  ),
                },
              ],
            },
          },
        },
        modellingAndValidation: {
          dataSourcesTreatmentEtc: {
            useAdviceForDataSet: [{ '@xml:lang': 'en', '#text': 'Offline regression test' }],
          },
          validation: {
            review: {
              '@type': 'Independent external review',
              'common:reviewDetails': [{ '@xml:lang': 'en', '#text': 'Reviewed' }],
              'common:referenceToNameOfReviewerAndInstitution': ref(
                'contact data set',
                contactUuid,
              ),
            },
          },
          complianceDeclarations: {
            compliance: {
              'common:referenceToComplianceSystem': ref('source data set', complianceSourceUuid),
              'common:approvalOfOverallCompliance': 'Fully compliant',
              'common:nomenclatureCompliance': 'Fully compliant',
              'common:methodologicalCompliance': 'Fully compliant',
              'common:reviewCompliance': 'Fully compliant',
              'common:documentationCompliance': 'Fully compliant',
              'common:qualityCompliance': 'Fully compliant',
            },
          },
        },
        administrativeInformation: {
          'common:commissionerAndGoal': {
            'common:referenceToCommissioner': ref('contact data set', contactUuid),
            'common:intendedApplications': [{ '@xml:lang': 'en', '#text': 'Regression testing' }],
          },
          dataGenerator: {
            'common:referenceToPersonOrEntityGeneratingTheDataSet': ref(
              'contact data set',
              contactUuid,
            ),
          },
          dataEntryBy: {
            'common:timeStamp': '2026-01-01T00:00:00Z',
            'common:referenceToDataSetFormat': ref('source data set', formatSourceUuid),
            'common:referenceToPersonOrEntityEnteringTheData': ref('contact data set', contactUuid),
          },
          publicationAndOwnership: {
            'common:dataSetVersion': version,
            'common:permanentDataSetURI': 'https://example.com/models/two-process',
            'common:referenceToOwnershipOfDataSet': ref('contact data set', contactUuid),
            'common:copyright': 'false',
            'common:licenseType': 'Free of charge for all users and uses',
          },
        },
      },
    };

    const originalFetch = globalThis.fetch;
    const lookupRequests: Array<{ url: URL; auth: string | null }> = [];
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      lookupRequests.push({ url, auth: request.headers.get('authorization') });
      assert.equal(url.pathname, '/rest/v1/processes');

      const rows = [
        {
          id: upstreamProcessUuid,
          version,
          json_ordered: {
            processDataSet: {
              processInformation: {
                dataSetInformation: {
                  name: {
                    baseName: [{ '@xml:lang': 'en', '#text': 'Pig iron smelting' }],
                  },
                },
                quantitativeReference: { referenceToReferenceFlow: '10' },
              },
              exchanges: {
                exchange: [
                  {
                    '@dataSetInternalID': '10',
                    exchangeDirection: 'Output',
                    quantitativeReference: true,
                    meanAmount: '1',
                    referenceToFlowDataSet: ref(
                      'flow data set',
                      intermediateFlowUuid,
                      'Molten pig iron',
                    ),
                  },
                ],
              },
            },
          },
        },
        {
          id: downstreamProcessUuid,
          version,
          json_ordered: {
            processDataSet: {
              processInformation: {
                dataSetInformation: {
                  name: {
                    baseName: [{ '@xml:lang': 'en', '#text': 'Hot steel rolling' }],
                  },
                },
                quantitativeReference: { referenceToReferenceFlow: '21' },
              },
              exchanges: {
                exchange: [
                  {
                    '@dataSetInternalID': '20',
                    exchangeDirection: 'Input',
                    meanAmount: '2.5',
                    referenceToFlowDataSet: ref(
                      'flow data set',
                      intermediateFlowUuid,
                      'Molten pig iron',
                    ),
                  },
                  {
                    '@dataSetInternalID': '21',
                    exchangeDirection: 'Output',
                    quantitativeReference: true,
                    meanAmount: '1',
                    referenceToFlowDataSet: ref(
                      'flow data set',
                      finalProductFlowUuid,
                      'Rolled steel sheet',
                    ),
                  },
                ],
              },
            },
          },
        },
      ];

      return new Response(JSON.stringify(rows), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    try {
      const prepared = await prepareLifecycleModelFile(
        {
          payload: {
            ...validTwoProcessModel,
            json_tg: { xflow: { nodes: [], edges: [] }, submodels: [] },
          },
        },
        'test-bearer',
      );

      assert.equal(lookupRequests.length, 1);
      assert.equal(lookupRequests[0]?.auth, 'Bearer test-bearer');

      assert.equal(prepared.sourceFormat, 'platform_bundle');
      assert.equal(prepared.lifecycleModelId, modelUuid);
      assert.equal(prepared.lifecycleModelVersion, version);
      assert.equal(prepared.jsonTgSource, 'generated');
      assert.equal(prepared.processCount, 2);
      assert.equal(prepared.nodeCount, 2);
      assert.equal(prepared.edgeCount, 1);
      assert.equal(prepared.submodelCount, 1);
      assert.equal(prepared.ruleVerification, true);
      assert.equal(prepared.validationIssueCount, 0);
      assert.deepEqual(prepared.validationIssues, []);
      assert.equal('json_tg' in prepared.jsonOrdered, false);

      const xflow = prepared.jsonTg.xflow as {
        nodes: Array<{
          id: string;
          position: { x: number; y: number };
          data: {
            id: string;
            version: string;
            index: string;
            quantitativeReference: string;
            targetAmount: string;
            multiplicationFactor: string;
          };
          ports: {
            items: Array<{
              id: string;
              group: string;
              data: { flowId: string; quantitativeReference: boolean };
            }>;
          };
        }>;
        edges: Array<{
          source: { cell: string; port: string };
          target: { cell: string; port: string };
          data: {
            connection: {
              outputExchange: {
                '@flowUUID': string;
                downstreamProcess: { '@id': string; '@flowUUID': string };
              };
              exchangeAmount: string;
            };
            node: {
              sourceNodeID: string;
              sourceProcessId: string;
              targetNodeID: string;
              targetProcessId: string;
            };
          };
        }>;
      };
      const submodels = prepared.jsonTg.submodels as Array<{
        id: string;
        type: string;
        finalId: Record<string, unknown>;
      }>;

      assert.equal(xflow.nodes.length, 2);
      const upstreamNode = xflow.nodes.find((node) => node.data.index === '0');
      const downstreamNode = xflow.nodes.find((node) => node.data.index === '1');
      assert.ok(upstreamNode && downstreamNode);

      assert.equal(upstreamNode.id, upstreamProcessUuid);
      assert.equal(upstreamNode.data.quantitativeReference, '0');
      assert.equal(upstreamNode.data.multiplicationFactor, '2.5');
      assert.deepEqual(
        upstreamNode.ports.items.map((port) => ({
          id: port.id,
          group: port.group,
          flowId: port.data.flowId,
        })),
        [
          {
            id: `OUTPUT:${intermediateFlowUuid}`,
            group: 'groupOutput',
            flowId: intermediateFlowUuid,
          },
        ],
      );

      assert.equal(downstreamNode.id, downstreamProcessUuid);
      assert.equal(downstreamNode.data.quantitativeReference, '1');
      assert.equal(downstreamNode.data.targetAmount, '1');
      assert.ok(
        upstreamNode.position.x < downstreamNode.position.x,
        'LR dagre layout must place upstream process left of downstream process',
      );
      assert.deepEqual(
        downstreamNode.ports.items.map((port) => ({
          id: port.id,
          group: port.group,
          flowId: port.data.flowId,
          quantitativeReference: port.data.quantitativeReference,
        })),
        [
          {
            id: `INPUT:${intermediateFlowUuid}`,
            group: 'groupInput',
            flowId: intermediateFlowUuid,
            quantitativeReference: false,
          },
          {
            id: `OUTPUT:${finalProductFlowUuid}`,
            group: 'groupOutput',
            flowId: finalProductFlowUuid,
            quantitativeReference: true,
          },
        ],
      );

      assert.equal(xflow.edges.length, 1);
      const edge = xflow.edges[0];
      assert.ok(edge);
      assert.deepEqual(edge.source, {
        cell: upstreamProcessUuid,
        port: `OUTPUT:${intermediateFlowUuid}`,
      });
      assert.deepEqual(edge.target, {
        cell: downstreamProcessUuid,
        port: `INPUT:${intermediateFlowUuid}`,
      });
      assert.equal(edge.data.connection.outputExchange['@flowUUID'], intermediateFlowUuid);
      assert.equal(edge.data.connection.outputExchange.downstreamProcess['@id'], '1');
      assert.equal(edge.data.connection.exchangeAmount, '2.5');
      assert.equal(edge.data.node.sourceNodeID, upstreamProcessUuid);
      assert.equal(edge.data.node.sourceProcessId, upstreamProcessUuid);
      assert.equal(edge.data.node.targetNodeID, downstreamProcessUuid);
      assert.equal(edge.data.node.targetProcessId, downstreamProcessUuid);

      assert.deepEqual(submodels, [
        {
          id: resultingProcessUuid,
          type: 'primary',
          finalId: {
            nodeId: downstreamProcessUuid,
            processId: downstreamProcessUuid,
            allocatedExchangeFlowId: finalProductFlowUuid,
            allocatedExchangeDirection: 'Output',
          },
        },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
