const BasePlugin = require("./base.plugin");
const JobService = require("../../services/jobService");
const AIDataService = require("../../services/aiDataService");

class JobsPlugin extends BasePlugin {
  constructor() {
    super("JobsPlugin", "Jobs");

    // Tool: get_jobs
    this.tools["get_jobs"] = {
      name: "get_jobs",
      description: "Retrieves jobs with an optional status filter. Employees receive only their directly assigned jobs; authorized managers receive company jobs.",
      allowedRoles: ["owner", "hr", "admin", "employee"],
      isDestructive: false,
      parameters: {
        type: "object",
        properties: {
          status: { type: "string", description: "Filter by job status: 'accepted', 'active', 'completed', 'in_progress', 'pending', 'open'" },
          limit: { type: "number", description: "Max records to return (default 20)" },
        },
      },
      execute: async (params, context) => {
        if (String(context.user.role || "").toLowerCase() === "employee") {
          return await AIDataService.getEmployeeAssignedJobs({
            userId: context.user.id,
            companyId: context.user.companyId,
            status: params.status,
            limit: params.limit,
          });
        }
        return await JobService.getJobs({
          companyId: context.user.companyId,
          status: params.status,
          limit: params.limit,
        });
      },
    };

    // Tool: search_jobs
    this.tools["search_jobs"] = {
      name: "search_jobs",
      description: "Searches authorized jobs by title, description, ID prefix, or status (including 'accepted' and 'active'). Always use this when the user asks about a specific job or accepted jobs.",
      allowedRoles: ["owner", "hr", "admin", "employee"],
      isDestructive: false,
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Job title, keyword, or ID prefix to search for" },
          status: { type: "string", description: "Optional status filter: 'accepted', 'active', 'pending', 'in_progress', 'completed'" },
          limit: { type: "number", description: "Max matching records to return (default 10)" },
        },
      },
      execute: async (params, context) => {
        return await AIDataService.searchJobs({
          companyId: context.user.companyId,
          userId: context.user.id,
          role: context.user.role,
          query: params.query,
          status: params.status,
          limit: params.limit,
        });
      },
    };

    // Tool: get_job_details
    this.tools["get_job_details"] = {
      name: "get_job_details",
      description: "Retrieves full details for a specific job (description, assigner, due date, location, status, progress, accepted/started/completed timestamps) by jobId or title.",
      allowedRoles: ["owner", "hr", "admin", "employee"],
      isDestructive: false,
      parameters: {
        type: "object",
        properties: {
          jobId: { type: "string", description: "Exact job UUID or ID" },
          title: { type: "string", description: "Job title or partial title" },
        },
      },
      execute: async (params, context) => {
        return await AIDataService.getJobDetails({
          companyId: context.user.companyId,
          userId: context.user.id,
          role: context.user.role,
          jobId: params.jobId,
          title: params.title,
        });
      },
    };

    // Tool: get_delayed_jobs
    this.tools["get_delayed_jobs"] = {
      name: "get_delayed_jobs",
      description: "Identifies overdue or delayed jobs that are not yet completed.",
      allowedRoles: ["owner", "hr", "admin", "employee"],
      isDestructive: false,
      parameters: {
        type: "object",
        properties: {},
      },
      execute: async (params, context) => {
        if (String(context.user.role || "").toLowerCase() === "employee") {
          return await AIDataService.getEmployeeDelayedJobs({
            userId: context.user.id,
            companyId: context.user.companyId,
          });
        }
        return await JobService.getDelayedJobs({
          companyId: context.user.companyId,
        });
      },
    };

    // Tool: create_job
    this.tools["create_job"] = {
      name: "create_job",
      description: "Creates a new job in SmartERP.",
      allowedRoles: ["owner", "hr", "admin"],
      isDestructive: true,
      requiresTransactionalAudit: true,
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "Job title / title of task" },
          description: { type: "string", description: "Detailed description" },
          priority: { type: "string", description: "Priority: 'low', 'medium', 'high', 'urgent'" },
        },
        required: ["title"],
      },
      execute: async (params, context) => {
        return await JobService.createJob({
          companyId: context.user.companyId,
          createdBy: context.user.id,
          title: params.title,
          description: params.description,
          priority: params.priority,
          queryable: context.dbClient,
        });
      },
    };
  }
}

module.exports = JobsPlugin;
