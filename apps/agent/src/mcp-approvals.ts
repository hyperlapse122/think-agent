import type { Approvals } from "./approvals.ts";
import { containsCredential, containsCredentialFields } from "./credential-filter.ts";
import type { McpApprovalBinding, McpCall, McpServers } from "./mcp.ts";

export class McpApprovals {
	constructor(
		private readonly approvals: Approvals,
		private readonly servers: McpServers,
	) {}

	async prepare(conversation: string, run: string, call: McpCall) {
		const epoch = this.approvals.mcpEpoch(conversation);
		const { target, mode } = await this.servers.approvalStatus(call);
		if (epoch === undefined || epoch !== this.approvals.mcpEpoch(conversation)) {
			throw new Error("The conversation was reset. Request a new approval.");
		}
		if (
			mode !== "ask" ||
			this.approvals.turnAccess(conversation, run) !== "owner" ||
			containsCredential(call.tool) ||
			containsCredentialFields(call.input) ||
			/[\r\n]/u.test(call.tool)
		) {
			return { target };
		}
		return { target, reuse: { epoch, grant: this.approvals.mcpGrant(conversation, target) } };
	}

	async dispatch(
		conversation: string,
		run: string,
		call: McpCall,
		{ target, decision, reuse }: McpApprovalBinding,
		signal: AbortSignal,
		reportCheck?: () => void,
	) {
		return this.servers.callApproved(
			call,
			target,
			reuse &&
				((mode) => {
					if (
						this.approvals.mcpEpoch(conversation) !== reuse.epoch ||
						this.approvals.turnAccess(conversation, run) !== "owner"
					) {
						throw new Error("The MCP approval no longer applies. Request a new approval.");
					}
					const permitted = reuse.grant
						? mode === "ask" && this.approvals.mcpGrant(conversation, target, reuse.grant)
						: this.approvals.mcpDecision(conversation, decision, target, mode);
					if (!permitted) {
						throw new Error("The MCP approval no longer applies. Request a new approval.");
					}
				}),
			signal,
			reportCheck,
		);
	}

	async reset(conversation: string, clear: () => Promise<void>) {
		this.approvals.beginMcpReset(conversation);
		try {
			await clear();
		} finally {
			this.approvals.endMcpReset(conversation);
		}
	}
}
