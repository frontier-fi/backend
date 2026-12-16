import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Chain } from '@prisma/client';

const {
    mockUserCreateMany,
    mockWalletBalanceUpsert,
    mockWalletBalanceDeleteMany,
    mockLastBlockSyncedUpsert,
    mockExecuteRaw,
    mockTransaction,
    mockGetLastSyncedBlock,
    mockGetBlockNumber,
    mockGetEvents,
} = vi.hoisted(() => {
    const mockUserCreateMany = vi.fn((args: unknown) => Promise.resolve({ op: 'user.createMany', args }));
    const mockWalletBalanceUpsert = vi.fn((args: unknown) => Promise.resolve({ op: 'walletBalance.upsert', args }));
    const mockWalletBalanceDeleteMany = vi.fn((args: unknown) =>
        Promise.resolve({ op: 'walletBalance.deleteMany', args }),
    );
    const mockLastBlockSyncedUpsert = vi.fn((args: unknown) => Promise.resolve({ op: 'lastBlockSynced.upsert', args }));
    const mockExecuteRaw = vi.fn((strings: TemplateStringsArray, ...values: unknown[]) =>
        Promise.resolve({ op: 'executeRaw', sql: strings.join('?'), values }),
    );

    return {
        mockUserCreateMany,
        mockWalletBalanceUpsert,
        mockWalletBalanceDeleteMany,
        mockLastBlockSyncedUpsert,
        mockExecuteRaw,
        mockTransaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
        mockGetLastSyncedBlock: vi.fn(),
        mockGetBlockNumber: vi.fn(),
        mockGetEvents: vi.fn(),
    };
});

vi.mock('../../../../../prisma/prisma-client', () => ({
    prisma: {
        prismaUser: { createMany: mockUserCreateMany },
        prismaUserWalletBalance: {
            upsert: mockWalletBalanceUpsert,
            deleteMany: mockWalletBalanceDeleteMany,
        },
        prismaLastBlockSynced: { upsert: mockLastBlockSyncedUpsert },
        $executeRaw: mockExecuteRaw,
        $transaction: mockTransaction,
    },
}));

vi.mock('../../../../actions/last-synced-block', () => ({
    getLastSyncedBlock: mockGetLastSyncedBlock,
}));

vi.mock('../../../../sources/viem-client', () => ({
    getViemClient: () => ({
        getBlockNumber: mockGetBlockNumber,
    }),
}));

vi.mock('../../../../web3/events', () => ({
    getEvents: mockGetEvents,
}));

import { createPublicClient, custom, encodeFunctionResult, parseAbi, zeroAddress } from 'viem';
import { base } from 'viem/chains';
import { syncBptBalancesFromRpc } from './sync-bpt-balances-from-rpc';

const poolId = '0x1111111111111111111111111111111111111111';
const receiver = '0x2222222222222222222222222222222222222222';
const aggregateAbi = parseAbi([
    'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
]);
const balanceAbi = parseAbi(['function balanceOf(address) view returns (uint256)']);
const positiveBalance = encodeFunctionResult({ abi: balanceAbi, result: 2n * 10n ** 18n });

async function runTwoScans(firstReadFails: boolean) {
    let checkpoint = 1000;
    let tip = 1020n;
    let failRead = firstReadFails;
    const scanStarts: number[] = [];

    mockGetLastSyncedBlock.mockImplementation(async () => checkpoint);
    mockLastBlockSyncedUpsert.mockImplementation(async (args: any) => {
        checkpoint = args.update.blockNumber;
        return { op: 'lastBlockSynced.upsert', args };
    });
    mockGetEvents.mockImplementation(async (from: number, to: number) => {
        scanStarts.push(from);
        return from <= 1010 && 1010 <= to ? [{ address: poolId, args: { from: zeroAddress, to: receiver } }] : [];
    });
    const request = vi.fn(async ({ method }: { method: string }) => {
        if (method !== 'eth_call') throw new Error('Unexpected RPC method ' + method);
        if (failRead) throw new Error('Mock upstream RPC timeout');
        return encodeFunctionResult({
            abi: aggregateAbi,
            result: [{ success: true, returnData: positiveBalance }],
        });
    });
    const viem = createPublicClient({ chain: base, transport: custom({ request }, { retryCount: 0 }) });
    const client = { ...viem, getBlockNumber: async () => tip };
    if (firstReadFails) {
        await expect(syncBptBalancesFromRpc([poolId], client as any, Chain.BASE, 'BPT_BALANCES_V3')).rejects.toThrow(
            'Failed to read BPT balance',
        );
        expect(mockTransaction).not.toHaveBeenCalled();
    } else {
        await syncBptBalancesFromRpc([poolId], client as any, Chain.BASE, 'BPT_BALANCES_V3');
    }
    const firstCheckpoint = checkpoint;

    failRead = false;
    tip = 1040n;
    await syncBptBalancesFromRpc([poolId], client as any, Chain.BASE, 'BPT_BALANCES_V3');

    return {
        firstCheckpoint,
        checkpoint,
        scanStarts,
        rpcBalanceCalls: request.mock.calls.length,
        upserts: mockWalletBalanceUpsert.mock.calls.length,
    };
}

describe('BPT RPC fallback checkpoint', () => {
    beforeEach(() => vi.clearAllMocks());

    it('indexes a mint and advances the checkpoint when balanceOf succeeds', async () => {
        expect(await runTwoScans(false)).toEqual({
            firstCheckpoint: 1020,
            checkpoint: 1040,
            scanStarts: [995, 1015],
            rpcBalanceCalls: 1,
            upserts: 1,
        });
    });

    it('retries the mint after a failed balance read instead of moving past it', async () => {
        const result = await runTwoScans(true);
        expect(result).toEqual({
            firstCheckpoint: 1000,
            checkpoint: 1040,
            scanStarts: [995, 995],
            rpcBalanceCalls: 2,
            upserts: 1,
        });
    });

    it('accepts a successful zero balance and removes the old holder row', async () => {
        mockGetLastSyncedBlock.mockResolvedValue(1000);
        mockGetEvents.mockResolvedValue([{ address: poolId, args: { from: receiver, to: zeroAddress } }]);
        const request = vi.fn(async () =>
            encodeFunctionResult({
                abi: aggregateAbi,
                result: [{ success: true, returnData: encodeFunctionResult({ abi: balanceAbi, result: 0n }) }],
            }),
        );
        const viem = createPublicClient({ chain: base, transport: custom({ request }, { retryCount: 0 }) });
        const client = { ...viem, getBlockNumber: async () => 1020n };

        await syncBptBalancesFromRpc([poolId], client as any, Chain.BASE, 'BPT_BALANCES_V3');

        expect(request).toHaveBeenCalledTimes(1);
        expect(mockWalletBalanceDeleteMany).toHaveBeenCalledWith({
            where: { id: { in: [`${poolId}-${receiver}`] }, chain: Chain.BASE },
        });
        expect(mockLastBlockSyncedUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                update: { blockNumber: 1020 },
            }),
        );
    });

    it('retries the whole batch when one of two balance reads fails', async () => {
        const secondReceiver = '0x3333333333333333333333333333333333333333';
        let checkpoint = 1000;
        let tip = 1020n;
        let failSecondRead = true;
        const scanStarts: number[] = [];

        mockGetLastSyncedBlock.mockImplementation(async () => checkpoint);
        mockLastBlockSyncedUpsert.mockImplementation(async (args: any) => {
            checkpoint = args.update.blockNumber;
            return { op: 'lastBlockSynced.upsert', args };
        });
        mockGetEvents.mockImplementation(async (from: number, to: number) => {
            scanStarts.push(from);
            return from <= 1010 && 1010 <= to
                ? [
                      { address: poolId, args: { from: zeroAddress, to: receiver } },
                      { address: poolId, args: { from: zeroAddress, to: secondReceiver } },
                  ]
                : [];
        });
        const request = vi.fn(async () =>
            encodeFunctionResult({
                abi: aggregateAbi,
                result: [
                    { success: true, returnData: positiveBalance },
                    failSecondRead
                        ? { success: false, returnData: '0x' }
                        : { success: true, returnData: positiveBalance },
                ],
            }),
        );
        const viem = createPublicClient({ chain: base, transport: custom({ request }, { retryCount: 0 }) });
        const client = { ...viem, getBlockNumber: async () => tip };

        await expect(syncBptBalancesFromRpc([poolId], client as any, Chain.BASE, 'BPT_BALANCES_V3')).rejects.toThrow(
            'Failed to read BPT balance',
        );
        expect(checkpoint).toBe(1000);
        expect(mockTransaction).not.toHaveBeenCalled();
        expect(mockWalletBalanceUpsert).not.toHaveBeenCalled();

        failSecondRead = false;
        tip = 1040n;
        await syncBptBalancesFromRpc([poolId], client as any, Chain.BASE, 'BPT_BALANCES_V3');

        expect(scanStarts).toEqual([995, 995]);
        expect(mockWalletBalanceUpsert).toHaveBeenCalledTimes(2);
        expect(checkpoint).toBe(1040);
    });
});
