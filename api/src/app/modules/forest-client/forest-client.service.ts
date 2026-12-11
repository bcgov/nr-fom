import { DateTimeUtil } from '@api-core/dateTimeUtil';
import { DataService } from '@core';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { PinoLogger } from 'nestjs-pino';
import { Repository } from 'typeorm';
import { ForestClientResponse } from './forest-client.dto';
import { ForestClient } from './forest-client.entity';
import { AppConfigService } from '@api-modules/app-config/app-config.provider';
import { ClientAppIntegrationService } from '@api-core/client-app-integration/client-app-integration.service';
import { ClientAppIntegrationResponse } from '@api-core/client-app-integration/client-app-integration.dto';
import { USER_SYSTEM } from '@src/app-constants';


@Injectable()
export class ForestClientService extends DataService<ForestClient, Repository<ForestClient>, ForestClientResponse> {

  constructor(
    @InjectRepository(ForestClient)
    repository: Repository<ForestClient>,
    logger: PinoLogger,
    private configService: AppConfigService,
    private clientAppIntegrationService: ClientAppIntegrationService
  ) {
    super(repository, new ForestClient(), logger);
  }

  // Return ForestClients matching the specified numbers. If no numbers are specified, nothing is returned.
  async find(forestClientNumbers: string[]): Promise<ForestClientResponse[]> {   
    this.logger.debug('Find criteria: %o', forestClientNumbers);

    if (!forestClientNumbers || forestClientNumbers.length == 0) {
      return Promise.resolve([]);
    }
    const query = this.repository.createQueryBuilder("fc")
      .addOrderBy('fc.name', 'ASC') // Newest first
      ;
    query.andWhere("fc.forest_client_number IN (:...forestClientNumbers)", { forestClientNumbers: forestClientNumbers});
  
    const result:ForestClient[] = await query.getMany();

    return result.map(forestClient => this.convertEntity(forestClient));
  }

  /**
   * Forest_Client data refreshing to app_fom.forest_client table.
   */
  async batchClientDataRefresh(): Promise<void> {
    this.logger.info(`Starting batch data refreshing on ${DateTimeUtil.nowBC()} for app_fom.forest_client records...`);
    const pageSize = this.configService.get("fcApiBatchSearchPageSize");
    let fetchedCount = 0;
    let writtenCount = 0;

    for (let currentPage = 0; ; currentPage++) {
      const fetchedData = await this.clientAppIntegrationService.fetchClientNonIndividuals(
        currentPage,
        pageSize,
        ClientAppIntegrationService.SORT_BY_CLIENT_NUMBER
      );
      if (!fetchedData?.length) {
        break;
      }
      fetchedCount += fetchedData.length;
      // Awaited per page: the batch runner calls process.exit() as soon as this method resolves,
      // so any write still in flight would be silently dropped (the newest, highest-numbered clients).
      writtenCount += await this.upsertClientPage(fetchedData);
    }

    this.logger.info(`Completed batch data refreshing: fetched ${fetchedCount}, written ${writtenCount}, on ${DateTimeUtil.nowBC()}`);
    if (writtenCount !== fetchedCount) {
      throw new Error(`Forest client refresh wrote ${writtenCount} of ${fetchedCount} fetched records.`);
    }
  }

  /**
   * Inserts or updates one page of clients in a single statement and returns the number of rows written.
   * New rows get create_user SYSTEM; existing rows keep their create audit columns and get name,
   * update audit columns and revision_count bumped. Duplicate client numbers within a page are
   * collapsed (last wins), since Postgres rejects an ON CONFLICT statement touching a row twice.
   */
  private async upsertClientPage(clients: ClientAppIntegrationResponse[]): Promise<number> {
    const byId = new Map<string, string>();
    clients.forEach(client => byId.set(client.id, client.name));

    const result = await this.repository.query(
      `INSERT INTO app_fom.forest_client (forest_client_number, name, create_user)
       SELECT id, name, $3 FROM unnest($1::varchar[], $2::varchar[]) AS page(id, name)
       ON CONFLICT (forest_client_number) DO UPDATE
         SET name = EXCLUDED.name,
             update_user = $3,
             update_timestamp = now(),
             revision_count = app_fom.forest_client.revision_count + 1
       RETURNING forest_client_number`,
      [[...byId.keys()], [...byId.values()], USER_SYSTEM]
    );
    // Duplicates collapsed above still count as written for the fetched-vs-written check.
    return result.length + (clients.length - byId.size);
  }

  convertEntity(entity: ForestClient):ForestClientResponse {
    var dto = new ForestClientResponse();
    // Read-only so don't bother returning audit columns
    dto.id = entity.id;
    dto.name = entity.name;
    return dto;
  }

}
