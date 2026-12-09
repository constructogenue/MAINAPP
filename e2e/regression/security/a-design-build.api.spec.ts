import { runRow, test } from './_helpers-a';
import './_rows-a-design-build';

/** The tests of the rows in `_rows-a-design-build.ts` (plan 70, section (a)): the bodies live there so the route audit (T-SEC-134) can run them too. */

test('T-SEC-102 · PUT /design-build/brief/projects/:projectId: procurement saves a brief; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-102', sec));

test('T-SEC-103 · POST /design-build/brief/:briefId/status: procurement issues a draft brief; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-103', sec));

test('T-SEC-104 · POST /design-build/brief/:briefId/statements: procurement adds a brief statement; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-104', sec));

test('T-SEC-105 · DELETE /design-build/brief/:briefId/statements/:statementId: procurement removes a brief statement; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-105', sec));

test('T-SEC-106 · PUT /design-build/brief/:briefId/rooms: procurement saves a brief room; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-106', sec));

test('T-SEC-107 · DELETE /design-build/brief/:briefId/rooms/:roomId: procurement removes a brief room; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-107', sec));

test('T-SEC-108 · POST /design-build/deliverables/projects/:projectId: procurement adds a deliverable; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-108', sec));

test('T-SEC-109 · POST /design-build/deliverables/:deliverableId/submit: procurement submits a deliverable; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-109', sec));

test('T-SEC-110 · POST /design-build/deliverables/:deliverableId/review: procurement reviews a submitted deliverable; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-110', sec));

test('T-SEC-111 · POST /design-build/selections/projects/:projectId: procurement adds a selection; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-111', sec));

test('T-SEC-112 · POST /design-build/selections/:selectionId/decide: procurement decides a selection; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-112', sec));

test('T-SEC-113 · POST /design-build/selections/:selectionId/substitutions: procurement proposes a substitution; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-113', sec));

test('T-SEC-114 · POST /design-build/substitutions/:substitutionId/decide: procurement decides a substitution; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-114', sec));

test('T-SEC-115 · PUT /design-build/agreement/projects/:projectId: procurement saves an agreement; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-115', sec));

test('T-SEC-116 · PUT /design-build/agreement/projects/:projectId/stages: procurement sets the payment stages of a draft agreement; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-116', sec));

test('T-SEC-117 · POST /design-build/agreement/projects/:projectId/status: procurement issues a draft agreement at 100%; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-117', sec));

test('T-SEC-118 · POST /design-build/joinery/projects/:projectId: procurement adds a joinery package; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-118', sec));

test('T-SEC-119 · POST /design-build/joinery/stages/:stageId/complete: procurement completes a joinery stage; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-119', sec));

test('T-SEC-120 · POST /design-build/milestones/projects/:projectId: the project manager adds a milestone; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-120', sec));

test('T-SEC-121 · POST /design-build/milestones/:milestoneId/progress: the project manager records progress; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-121', sec));

test('T-SEC-122 · POST /design-build/handover/projects/:projectId/items: the project manager raises a snag; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-122', sec));

test('T-SEC-123 · POST /design-build/handover/items/:itemId/rectify: the project manager rectifies a snag; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-123', sec));

test('T-SEC-124 · POST /design-build/handover/projects/:projectId/issue: the project manager issues the handover; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-124', sec));

test('T-SEC-125 · POST /design-build/warranty/projects/:projectId: the project manager raises a warranty case; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-125', sec));

test('T-SEC-126 · POST /design-build/warranty/:caseId/decide: the project manager moves a warranty case; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-126', sec));

test('T-SEC-127 · POST /design-build/timesheets/projects/:projectId: procurement books time; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-127', sec));

test('T-SEC-128 · POST /design-build/client-actions/projects/:projectId: procurement records a client\'s decision on a submitted deliverable; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-128', sec));
