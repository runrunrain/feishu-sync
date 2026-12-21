import type { LarkCliClient } from './lark-cli-client.js';
import type { LarkCliNodeInfo } from '../types/index.js';

/**
 * Lightweight result of +node-list (no obj_edit_time; situation B).
 * Fields validated by P0-Q1 实测 against lark-cli 1.0.53.
 */
export interface RawListNode {
  node_token: string;
  obj_token: string;
  obj_type: LarkCliNodeInfo['obj_type'];
  title: string;
  has_child: boolean;
  parent_node_token?: string;
  space_id?: string;
}

export interface RawTraversalResult {
  nodes: RawListNode[];
  complete: boolean;
  failedNodeTokens: string[];
}

/**
 * BFS traversal using `wiki +node-list`. Returns the raw node set
 * WITHOUT obj_edit_time (situation B), plus a completeness signal. A
 * failed level is still logged/skipped so users can see fresh data from
 * healthy branches, but the caller must treat the result as unsafe for
 * deletion inference.
 */
export async function bfsCollectRawNodes(
  client: Pick<LarkCliClient, 'listWikiNodes'>,
  spaceId: string,
  rootToken: string,
): Promise<RawTraversalResult> {
  const all: RawListNode[] = [];
  const failedNodeTokens: string[] = [];
  let complete = true;
  const queue: string[] = [rootToken];
  const visited = new Set<string>([rootToken]);

  while (queue.length > 0) {
    const currentToken = queue.shift()!;

    try {
      const nodes = await client.listWikiNodes({
        spaceId,
        parentNodeToken: currentToken,
      });

      for (const node of nodes as RawListNode[]) {
        // Defensive dedupe: lark-cli occasionally re-surfaces a node
        // via pagination echoes; cycle-break on node_token.
        if (visited.has(node.node_token)) continue;
        visited.add(node.node_token);

        all.push({
          node_token: node.node_token,
          obj_token: node.obj_token,
          obj_type: node.obj_type,
          title: node.title,
          has_child: !!node.has_child,
          parent_node_token: node.parent_node_token ?? currentToken,
          space_id: node.space_id ?? spaceId,
        });

        if (node.has_child) {
          queue.push(node.node_token);
        }
      }
    } catch (error) {
      // Single level failure should not interrupt the observational pass,
      // but must be carried all the way to compareWithLocalRecords so it
      // cannot produce an absence/deletion conclusion.
      complete = false;
      failedNodeTokens.push(currentToken);
      console.error(
        `[Wiki] Failed to list children:`,
        error
      );
      continue;
    }
  }

  return { nodes: all, complete, failedNodeTokens };
}
