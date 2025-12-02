import chalk from 'chalk';
import { Console, Effect, pipe } from 'effect';
import { ConfigManager } from '../../lib/config.js';
import { JiraClient } from '../../lib/jira-client.js';

// Helper function to escape XML special characters
function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

interface KanbanIssue {
  key: string;
  fields: {
    summary: string;
    status: { name: string };
    priority?: { name: string } | null;
    assignee?: { displayName: string } | null;
  };
  boardName: string;
  projectKey: string;
  columnName: string;
}

interface KanbanOptions {
  byAssignee?: boolean;
  column?: string;
  assignee?: string;
  unassigned?: boolean;
  since?: string;
  xml?: boolean;
}

// Effect wrapper for getting configuration and jira client
const getConfigEffect = () =>
  Effect.tryPromise({
    try: async () => {
      const configManager = new ConfigManager();
      try {
        const config = await configManager.getConfig();
        if (!config) {
          throw new Error('No configuration found. Please run "ji setup" first.');
        }
        const jiraClient = new JiraClient(config);
        return { config, configManager, jiraClient };
      } catch (error) {
        configManager.close();
        throw error;
      }
    },
    catch: (error) => new Error(`Failed to get configuration: ${error}`),
  });

// Effect for fetching kanban board issues
const getKanbanIssuesEffect = (jiraClient: JiraClient, projectFilter?: string, options?: KanbanOptions) =>
  Effect.tryPromise({
    try: async () => {
      // Fetch boards - use project filter if provided to ensure we get the right boards
      // (Jira API paginates results, so without a filter we might miss boards)
      const allBoards = projectFilter
        ? await jiraClient.getBoards({ projectKeyOrId: projectFilter })
        : await jiraClient.getBoards();

      // Filter for Kanban type locally (API type filter may not work consistently)
      const kanbanBoards = allBoards.filter((board) => board.type.toLowerCase() === 'kanban');

      const effectiveProject = projectFilter;
      const filteredBoards = kanbanBoards;

      if (filteredBoards.length === 0) {
        return { issues: [] as KanbanIssue[], effectiveProject, boardName: undefined };
      }

      // Use the first matching Kanban board
      const board = filteredBoards[0];
      const kanbanIssues: KanbanIssue[] = [];

      try {
        // Get board configuration for column mapping and filter JQL
        const config = await jiraClient.getBoardConfiguration(board.id);
        const columns = config.columns || [];
        const filterJql = config.filter?.query;

        // Create status -> column name mapping
        const statusToColumn: Record<string, string> = {};
        for (const column of columns) {
          for (const status of column.statuses || []) {
            if (status?.name) {
              statusToColumn[status.name.toLowerCase()] = column.name;
            }
          }
        }

        // Parse since filter (default: 14 days, "all" disables filter)
        const sinceValue = options?.since || '14d';
        const useTimeFilter = sinceValue.toLowerCase() !== 'all';

        // Build JQL: use board's filter + time filter + sort by updated
        let jql: string;
        if (filterJql) {
          // Remove any existing ORDER BY from the filter JQL
          const baseJql = filterJql.replace(/\s+ORDER\s+BY\s+.+$/i, '');
          if (useTimeFilter) {
            jql = `(${baseJql}) AND updated >= -${sinceValue} ORDER BY updated DESC`;
          } else {
            jql = `(${baseJql}) ORDER BY updated DESC`;
          }
        } else {
          // Fallback: search by project
          const projectKey = board.location?.projectKey;
          if (useTimeFilter) {
            jql = `project = "${projectKey}" AND updated >= -${sinceValue} ORDER BY updated DESC`;
          } else {
            jql = `project = "${projectKey}" ORDER BY updated DESC`;
          }
        }

        // Use search API instead of board issues API to get recent issues
        const searchResult = await jiraClient.searchIssues(jql, { maxResults: 50 });
        const issues = searchResult.issues;

        for (const issue of issues) {
          const statusName = issue.fields.status.name;
          const columnName = statusToColumn[statusName.toLowerCase()] || statusName;

          // Apply filters
          if (options?.unassigned && issue.fields.assignee) {
            continue;
          }

          if (options?.assignee) {
            const assigneeName = issue.fields.assignee?.displayName?.toLowerCase() || '';
            if (!assigneeName.includes(options.assignee.toLowerCase())) {
              continue;
            }
          }

          if (options?.column) {
            if (columnName.toLowerCase() !== options.column.toLowerCase()) {
              continue;
            }
          }

          kanbanIssues.push({
            key: issue.key,
            fields: issue.fields,
            boardName: board.name,
            projectKey: board.location?.projectKey || issue.key.split('-')[0],
            columnName,
          });
        }

        return { issues: kanbanIssues, effectiveProject, boardName: board.name, columns };
      } catch (error) {
        console.error(`Failed to get kanban data for board ${board.name}: ${error}`);
        return { issues: [] as KanbanIssue[], effectiveProject, boardName: board.name };
      }
    },
    catch: (error) => new Error(`Failed to fetch kanban issues: ${error}`),
  });

// Main Effect for showing kanban board
const showKanbanEffect = (projectFilter?: string, options: KanbanOptions = {}) =>
  pipe(
    getConfigEffect(),
    Effect.flatMap(({ config, configManager, jiraClient }) =>
      pipe(
        getKanbanIssuesEffect(jiraClient, projectFilter || config.defaultProject, options),
        Effect.flatMap(({ issues, effectiveProject, boardName, columns }) => {
          if (issues.length === 0) {
            let message: string;
            if (!boardName) {
              message = effectiveProject
                ? `No Kanban boards found for project ${effectiveProject.toUpperCase()}`
                : 'No Kanban boards found';
            } else if (options.unassigned) {
              message = 'No unassigned issues on Kanban board';
            } else if (options.column) {
              message = `No issues in column "${options.column}"`;
            } else if (options.assignee) {
              message = `No issues assigned to "${options.assignee}"`;
            } else {
              message = 'No issues on Kanban board';
            }

            return Effect.sync(() => console.log(chalk.gray(message)));
          }

          // Display results
          return Effect.sync(() => {
            if (options.xml) {
              displayXMLKanbanResults(issues, boardName || '', options, columns);
            } else if (options.byAssignee) {
              displayByAssigneeResults(issues, boardName || '', options);
            } else {
              displayByColumnResults(issues, boardName || '', options, columns);
            }
          });
        }),
        Effect.tap(() => Effect.sync(() => configManager.close())),
      ),
    ),
    Effect.catchAll((error) =>
      pipe(
        Console.error('Error fetching kanban data:', error.message),
        Effect.flatMap(() => Effect.fail(error)),
      ),
    ),
  );

export async function showKanban(projectFilter?: string, options: KanbanOptions = {}) {
  try {
    await Effect.runPromise(showKanbanEffect(projectFilter, options));
  } catch (_error) {
    process.exit(1);
  }
}

function displayByColumnResults(
  issues: KanbanIssue[],
  boardName: string,
  options: KanbanOptions,
  columns?: Array<{ name: string }>,
) {
  const filterDesc = getFilterDescription(options);
  console.log(
    chalk.gray(`Found ${issues.length} ${filterDesc}issue${issues.length !== 1 ? 's' : ''} on Kanban board\n`),
  );

  console.log(chalk.bold.cyan(boardName));
  console.log(chalk.gray('─'.repeat(50)));

  // Group by column
  const byColumn = issues.reduce(
    (acc, issue) => {
      if (!acc[issue.columnName]) acc[issue.columnName] = [];
      acc[issue.columnName].push(issue);
      return acc;
    },
    {} as Record<string, KanbanIssue[]>,
  );

  // Sort columns by board config order if available, otherwise alphabetically
  const columnOrder = columns?.map((c) => c.name) || [];
  const sortedColumns = Object.keys(byColumn).sort((a, b) => {
    const aIndex = columnOrder.indexOf(a);
    const bIndex = columnOrder.indexOf(b);
    if (aIndex !== -1 && bIndex !== -1) return aIndex - bIndex;
    if (aIndex !== -1) return -1;
    if (bIndex !== -1) return 1;
    return a.localeCompare(b);
  });

  for (const columnName of sortedColumns) {
    const columnIssues = byColumn[columnName];
    console.log(chalk.yellow(`\n${columnName} (${columnIssues.length})`));

    for (const issue of columnIssues) {
      const assignee = issue.fields.assignee?.displayName || 'Unassigned';
      const priority = issue.fields.priority?.name || 'None';

      console.log(`  ${chalk.bold(issue.key)} ${issue.fields.summary}`);
      console.log(`    ${chalk.gray(priority)} ${chalk.gray('•')} ${chalk.gray(assignee)}`);
    }
  }
  console.log();
}

function displayByAssigneeResults(issues: KanbanIssue[], boardName: string, options: KanbanOptions) {
  const filterDesc = getFilterDescription(options);
  console.log(
    chalk.gray(`Found ${issues.length} ${filterDesc}issue${issues.length !== 1 ? 's' : ''} on Kanban board\n`),
  );

  console.log(chalk.bold.cyan(boardName));
  console.log(chalk.gray('─'.repeat(50)));

  // Group by assignee
  const byAssignee = issues.reduce(
    (acc, issue) => {
      const assignee = issue.fields.assignee?.displayName || 'Unassigned';
      if (!acc[assignee]) acc[assignee] = [];
      acc[assignee].push(issue);
      return acc;
    },
    {} as Record<string, KanbanIssue[]>,
  );

  // Sort: assigned users first (alphabetically), then Unassigned at the end
  const sortedAssignees = Object.keys(byAssignee).sort((a, b) => {
    if (a === 'Unassigned') return 1;
    if (b === 'Unassigned') return -1;
    return a.localeCompare(b);
  });

  for (const assignee of sortedAssignees) {
    const assigneeIssues = byAssignee[assignee];
    console.log(chalk.yellow(`\n${assignee} (${assigneeIssues.length})`));

    for (const issue of assigneeIssues) {
      const priority = issue.fields.priority?.name || 'None';

      console.log(`  ${chalk.bold(issue.key)} ${issue.fields.summary}`);
      console.log(`    ${chalk.gray(issue.columnName)} ${chalk.gray('•')} ${chalk.gray(priority)}`);
    }
  }
  console.log();
}

function displayXMLKanbanResults(
  issues: KanbanIssue[],
  boardName: string,
  options: KanbanOptions,
  columns?: Array<{ name: string }>,
) {
  console.log('<kanban_issues>');
  console.log(`  <board>${escapeXml(boardName)}</board>`);
  console.log(`  <view>${options.byAssignee ? 'by_assignee' : 'by_column'}</view>`);
  console.log(`  <count>${issues.length}</count>`);

  if (options.column) {
    console.log(`  <column_filter>${escapeXml(options.column)}</column_filter>`);
  }
  if (options.assignee) {
    console.log(`  <assignee_filter>${escapeXml(options.assignee)}</assignee_filter>`);
  }
  if (options.unassigned) {
    console.log('  <unassigned_only>true</unassigned_only>');
  }

  if (issues.length > 0) {
    if (options.byAssignee) {
      // Group by assignee for XML
      const byAssignee = issues.reduce(
        (acc, issue) => {
          const assignee = issue.fields.assignee?.displayName || 'Unassigned';
          if (!acc[assignee]) acc[assignee] = [];
          acc[assignee].push(issue);
          return acc;
        },
        {} as Record<string, KanbanIssue[]>,
      );

      console.log('  <assignees>');
      for (const [assignee, assigneeIssues] of Object.entries(byAssignee)) {
        console.log('    <assignee>');
        console.log(`      <name>${escapeXml(assignee)}</name>`);
        console.log(`      <issue_count>${assigneeIssues.length}</issue_count>`);
        console.log('      <issues>');
        for (const issue of assigneeIssues) {
          outputIssueXML(issue);
        }
        console.log('      </issues>');
        console.log('    </assignee>');
      }
      console.log('  </assignees>');
    } else {
      // Group by column for XML
      const byColumn = issues.reduce(
        (acc, issue) => {
          if (!acc[issue.columnName]) acc[issue.columnName] = [];
          acc[issue.columnName].push(issue);
          return acc;
        },
        {} as Record<string, KanbanIssue[]>,
      );

      // Sort columns by board config order
      const columnOrder = columns?.map((c) => c.name) || [];
      const sortedColumns = Object.keys(byColumn).sort((a, b) => {
        const aIndex = columnOrder.indexOf(a);
        const bIndex = columnOrder.indexOf(b);
        if (aIndex !== -1 && bIndex !== -1) return aIndex - bIndex;
        if (aIndex !== -1) return -1;
        if (bIndex !== -1) return 1;
        return a.localeCompare(b);
      });

      console.log('  <columns>');
      for (const columnName of sortedColumns) {
        const columnIssues = byColumn[columnName];
        console.log('    <column>');
        console.log(`      <name>${escapeXml(columnName)}</name>`);
        console.log(`      <issue_count>${columnIssues.length}</issue_count>`);
        console.log('      <issues>');
        for (const issue of columnIssues) {
          outputIssueXML(issue);
        }
        console.log('      </issues>');
        console.log('    </column>');
      }
      console.log('  </columns>');
    }
  }

  console.log('</kanban_issues>');
}

function outputIssueXML(issue: KanbanIssue) {
  console.log('        <issue>');
  console.log(`          <key>${escapeXml(issue.key)}</key>`);
  console.log(`          <title>${escapeXml(issue.fields.summary)}</title>`);
  console.log(`          <status>${escapeXml(issue.fields.status.name)}</status>`);
  console.log(`          <column>${escapeXml(issue.columnName)}</column>`);
  console.log(`          <priority>${escapeXml(issue.fields.priority?.name || 'None')}</priority>`);
  console.log(`          <assignee>${escapeXml(issue.fields.assignee?.displayName || 'Unassigned')}</assignee>`);
  console.log(`          <project>${escapeXml(issue.projectKey)}</project>`);
  console.log('        </issue>');
}

function getFilterDescription(options: KanbanOptions): string {
  const parts: string[] = [];
  if (options.unassigned) parts.push('unassigned');
  if (options.column) parts.push(`in "${options.column}"`);
  if (options.assignee) parts.push(`for "${options.assignee}"`);
  return parts.length > 0 ? `${parts.join(' ')} ` : '';
}
