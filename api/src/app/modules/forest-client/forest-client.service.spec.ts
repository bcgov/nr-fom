import { ClientAppIntegrationResponse } from '@api-core/client-app-integration/client-app-integration.dto';
import { ClientAppIntegrationService } from '@api-core/client-app-integration/client-app-integration.service';
import { ForestClient } from '@api-modules/forest-client/forest-client.entity';
import { ForestClientService } from '@api-modules/forest-client/forest-client.service';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { AppConfigService } from '@src/app/modules/app-config/app-config.provider';
import { PinoLogger } from 'nestjs-pino';
import { USER_SYSTEM } from '@src/app-constants';
import { DataSource, Repository } from 'typeorm';

describe('ForestClientService', () => {
  let service: ForestClientService;
  let clientAppIntegrationService: ClientAppIntegrationService;
  let repository: Repository<ForestClient>;
  let configService: AppConfigService;
  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: provideDependencyMock()
    }).compile();

    service = module.get<ForestClientService>(ForestClientService);
    clientAppIntegrationService = module.get<ClientAppIntegrationService>(ClientAppIntegrationService);
    repository = module.get(getRepositoryToken(ForestClient));
    configService = module.get<AppConfigService>(AppConfigService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('batchClientDataRefresh', () => {
    let repositoryQuerySpy: jest.SpyInstance;
    let fetchClientNonIndividualsSpy: jest.SpyInstance;
    const PAGE_SIZE_DEFAULT = 1000;

    // Echo back one RETURNING row per client in the statement, like Postgres does.
    const echoRows = (_sql: string, params: unknown[]) =>
      Promise.resolve((params[0] as string[]).map(id => ({ forest_client_number: id })));

    beforeEach(async () => {
      repositoryQuerySpy = jest.spyOn(repository, 'query').mockImplementation(echoRows as never);
      fetchClientNonIndividualsSpy = jest.spyOn(clientAppIntegrationService, 'fetchClientNonIndividuals');
      jest.spyOn(configService, 'get').mockReturnValue(PAGE_SIZE_DEFAULT);
    });

    it('stops after the first page and writes nothing when the Client API returns no data', async () => {
      fetchClientNonIndividualsSpy.mockResolvedValue([]);

      await service.batchClientDataRefresh();

      expect(fetchClientNonIndividualsSpy).toHaveBeenCalledTimes(1);
      expect(fetchClientNonIndividualsSpy).toHaveBeenCalledWith(
        0, PAGE_SIZE_DEFAULT, ClientAppIntegrationService.SORT_BY_CLIENT_NUMBER
      );
      expect(repositoryQuerySpy).not.toHaveBeenCalled();
    });

    it('stops when the Client API resolves null for a page', async () => {
      fetchClientNonIndividualsSpy.mockResolvedValue(null);

      await service.batchClientDataRefresh();

      expect(fetchClientNonIndividualsSpy).toHaveBeenCalledTimes(1);
      expect(repositoryQuerySpy).not.toHaveBeenCalled();
    });

    it('writes each page with one statement carrying every client number and name', async () => {
      const stopAtPage = sampleClientAppIntegrationResponseList.length;
      fetchClientNonIndividualsSpy.mockImplementation(
        (page, pageSize, sortedColumn) => mockFetchClientNonIndividualsStopAtPage(stopAtPage, page, pageSize, sortedColumn)
      );

      await service.batchClientDataRefresh();

      expect(fetchClientNonIndividualsSpy).toHaveBeenCalledTimes(stopAtPage + 1);
      expect(repositoryQuerySpy).toHaveBeenCalledTimes(stopAtPage);
      sampleClientAppIntegrationResponseList.forEach((client, i) => {
        const [sql, params] = repositoryQuerySpy.mock.calls[i];
        expect(sql).toContain('ON CONFLICT (forest_client_number) DO UPDATE');
        expect(params).toEqual([[client.id], [client.name], USER_SYSTEM]);
      });
    });

    it('does not resolve, or fetch the next page, until the current page is written', async () => {
      // Regression: writes were fire-and-forget, so process.exit() after this method dropped the last pages.
      fetchClientNonIndividualsSpy.mockImplementation(
        (page, pageSize, sortedColumn) => mockFetchClientNonIndividualsStopAtPage(1, page, pageSize, sortedColumn)
      );
      let releaseWrite: (rows: unknown[]) => void = () => undefined;
      repositoryQuerySpy.mockImplementation(() => new Promise(resolve => { releaseWrite = resolve; }));

      let finished = false;
      const run = service.batchClientDataRefresh().then(() => { finished = true; });
      await new Promise(resolve => setImmediate(resolve));

      expect(repositoryQuerySpy).toHaveBeenCalledTimes(1);
      expect(fetchClientNonIndividualsSpy).toHaveBeenCalledTimes(1);
      expect(finished).toBe(false);

      releaseWrite([{ forest_client_number: sampleClientAppIntegrationResponseList[0].id }]);
      await run;

      expect(finished).toBe(true);
      expect(fetchClientNonIndividualsSpy).toHaveBeenCalledTimes(2);
    });

    it('rejects and stops fetching when a page write fails', async () => {
      fetchClientNonIndividualsSpy.mockImplementation(
        (page, pageSize, sortedColumn) => mockFetchClientNonIndividualsStopAtPage(3, page, pageSize, sortedColumn)
      );
      repositoryQuerySpy.mockRejectedValueOnce(new Error('connection terminated'));

      await expect(service.batchClientDataRefresh()).rejects.toThrow('connection terminated');
      expect(fetchClientNonIndividualsSpy).toHaveBeenCalledTimes(1);
    });

    it('rejects when the Client API call fails (e.g. expired API key)', async () => {
      fetchClientNonIndividualsSpy.mockRejectedValue(new Error('Request failed with status code 401'));

      await expect(service.batchClientDataRefresh()).rejects.toThrow('401');
      expect(repositoryQuerySpy).not.toHaveBeenCalled();
    });

    it('rejects when fewer rows are written than were fetched', async () => {
      fetchClientNonIndividualsSpy.mockImplementation(
        (page, pageSize, sortedColumn) => mockFetchClientNonIndividualsStopAtPage(2, page, pageSize, sortedColumn)
      );
      repositoryQuerySpy.mockResolvedValueOnce([]);

      await expect(service.batchClientDataRefresh()).rejects.toThrow('wrote 1 of 2');
    });

    it('collapses duplicate client numbers within a page (last name wins) and still completes', async () => {
      const [first, second] = sampleClientAppIntegrationResponseList;
      fetchClientNonIndividualsSpy
        .mockResolvedValueOnce([first, second, { ...first, name: 'RENAMED' }])
        .mockResolvedValueOnce([]);

      await service.batchClientDataRefresh();

      expect(repositoryQuerySpy).toHaveBeenCalledTimes(1);
      expect(repositoryQuerySpy.mock.calls[0][1]).toEqual([[first.id, second.id], ['RENAMED', second.name], USER_SYSTEM]);
    });

  });

});

// Mock function to simulate calling API fetching data with page in sequence.
// Note API "page" param starts at 0;
// To simplify, returns only 1 item in list.
// Can only be called with stopAtPage <= sampleClientAppIntegrationResponseList.length
async function mockFetchClientNonIndividualsStopAtPage(
  stopAtPage: number, 
  page: number, 
  _pageSize, 
  _sortedColumn): Promise<ClientAppIntegrationResponse[]> 
{
  if (page >= 0 && page < stopAtPage && stopAtPage <= sampleClientAppIntegrationResponseList.length) {
    return [sampleClientAppIntegrationResponseList[page]];
  }
  return []; // empty list to indicates API return empty result for page.
}

class ForestClientRepositoryFake {
  public query(): Promise<unknown[]> {
    return Promise.resolve([]);
  }
}

function provideDependencyMock(): Array<any> {
  const dependencyMock = [
    ForestClientService,
    {
      provide: getRepositoryToken(ForestClient),
      useClass: ForestClientRepositoryFake
    },
    {
      provide: DataSource,
      useValue: {
          getRepository: jest.fn()
      }
    },
    {
      provide: ClientAppIntegrationService,
      useValue: {
        fetchClientNonIndividuals: jest.fn()
      }
    },
    {
      provide: AppConfigService,
      useValue: {
        get: jest.fn((x) => x)
      }
    },
    {
      provide: PinoLogger,
      useValue: {
        info: jest.fn((x) => x),
        setContext: jest.fn((x) => x),
      }
    }
  ]
  return dependencyMock;
}

const sampleClientAppIntegrationResponseList = [
  {
    id: '00000001',
    name: 'MANAGEMENT ABEYANCE',
    clientStatusCode: 'ACT',
    clientTypeCode: 'C'
  },
  {
    id: '00000002',
    name: 'PENDING S & R BILLING',
    clientStatusCode: 'DAC',
    clientTypeCode: 'G'
  },
  {
    id: '00000003',
    name: 'SECURITY & DAMAGE DEPOSITS',
    clientStatusCode: 'DAC',
    clientTypeCode: 'G'
  },
  {
    id: '00000004',
    name: 'EXPORT DEPOSITS',
    clientStatusCode: 'ACT',
    clientTypeCode: 'C'
  },
  {
    id: '00000005',
    name: 'CHRISTMAS TREE DEPOSITS',
    clientStatusCode: 'DAC',
    clientTypeCode: 'C'
  }
] as ClientAppIntegrationResponse[];

