import poolResolver from './resolvers/pool.resolvers';
import protocolResolver from './resolvers/protocol.resolvers';
import sorResolver from './resolvers/sor.resolvers';
import tokenResolver from './resolvers/token.resolvers';

export const resolvers = {
    Query: {
        ...poolResolver.Query,
        ...protocolResolver.Query,
        ...sorResolver.Query,
        ...tokenResolver.Query,
    },
    GqlPoolSwapEventV3: poolResolver.GqlPoolSwapEventV3!,
};
