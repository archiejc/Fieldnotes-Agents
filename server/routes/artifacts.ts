import { and, eq } from 'drizzle-orm';
import { Router } from 'express';
import type {
  GeneratedArtifact,
  ListArtifactsResponse,
} from '../../src/domain/apiTypes';
import { deriveKnowledgeGraph } from '../../src/domain/workspace';
import { schema, type AppDatabase } from '../db/client';
import { ProjectNotFoundError } from '../db/workspaceHydrator';
import { renderArtifactMarkdown } from '../skills/grounded-synthesizer/citationValidator';
import {
  asyncHandler,
  HttpRequestError,
  hydrateEnrichedWorkspace,
  sanitizeDownloadFilename,
} from './projects';

export interface ArtifactsRouterDeps {
  db: AppDatabase;
}

export function createArtifactsRouter(deps: ArtifactsRouterDeps): Router {
  const router = Router();
  const { db } = deps;

  router.get(
    '/projects/:projectId/artifacts',
    asyncHandler(async (req, res) => {
      const { projectId } = req.params;
      const workspace = await hydrateEnrichedWorkspace(db, projectId);
      const payload: ListArtifactsResponse = {
        artifacts: workspace.artifactHistory ?? [],
      };
      res.status(200).json(payload);
    }),
  );

  router.get(
    '/projects/:projectId/artifacts/:artifactId/markdown',
    asyncHandler(async (req, res) => {
      const { projectId, artifactId } = req.params;

      const projRows = await db
        .select({ id: schema.projects.id })
        .from(schema.projects)
        .where(eq(schema.projects.id, projectId))
        .limit(1);
      if (projRows.length === 0) {
        throw new ProjectNotFoundError(projectId);
      }

      const artifactRows = await db
        .select()
        .from(schema.artifacts)
        .where(
          and(
            eq(schema.artifacts.projectId, projectId),
            eq(schema.artifacts.id, artifactId),
          ),
        )
        .limit(1);

      const row = artifactRows[0];
      if (!row) {
        throw new HttpRequestError(
          404,
          'ARTIFACT_NOT_FOUND',
          `Artifact "${artifactId}" was not found in project "${projectId}".`,
        );
      }

      let markdown = row.markdownContent ?? '';
      if (markdown.trim().length === 0) {
        const workspace = await hydrateEnrichedWorkspace(db, projectId);
        const artifactDto: GeneratedArtifact = {
          id: row.id,
          kind: row.kind,
          versionNo: row.versionNo,
          parentArtifactId: row.parentArtifactId ?? null,
          ...(row.customPrompt ? { customPrompt: row.customPrompt } : {}),
          title: row.title,
          subtitle: row.subtitle,
          generatedAtVersion: row.generatedAtVersion,
          groundedNodeCount: row.groundedNodeCount,
          groundedEdgeCount: row.groundedEdgeCount,
          sections: Array.isArray(row.sectionsJson) ? row.sectionsJson : [],
          evidenceGaps: Array.isArray(row.evidenceGapsJson)
            ? row.evidenceGapsJson
            : [],
          createdAt: row.createdAt.toISOString(),
        };
        const graph = deriveKnowledgeGraph(
          workspace,
          workspace.includeSuggestedInGraph ?? true,
        );
        markdown = renderArtifactMarkdown(artifactDto, {
          graph,
          slices: workspace.slices,
          sources: workspace.sources,
        });
      }

      const slug = sanitizeDownloadFilename(
        row.title || `${row.kind}-${row.id}`,
        'fieldnotes-deliverable',
      );
      const filename = `${slug}-v${row.versionNo}.md`;

      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.status(200).send(markdown);
    }),
  );

  return router;
}
