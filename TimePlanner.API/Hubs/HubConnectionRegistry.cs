namespace TimePlanner.API.Hubs;

/// <summary>
/// Which hub connections each signed-in user has open (a user can have several tabs/devices), so the server can move
/// all of them in or out of organization groups when a membership changes. In memory: this assumes ONE API instance;
/// scaling out needs Azure SignalR Service or a backplane.
/// </summary>
public sealed class HubConnectionRegistry
{
    private readonly object _gate = new();
    private readonly Dictionary<Guid, HashSet<string>> _connectionsByUser = new();

    public void Add(Guid userId, string connectionId)
    {
        lock (_gate)
        {
            if (!_connectionsByUser.TryGetValue(userId, out var connections))
            {
                connections = new HashSet<string>(StringComparer.Ordinal);
                _connectionsByUser[userId] = connections;
            }

            connections.Add(connectionId);
        }
    }

    public void Remove(Guid userId, string connectionId)
    {
        lock (_gate)
        {
            if (_connectionsByUser.TryGetValue(userId, out var connections)
                && connections.Remove(connectionId)
                && connections.Count == 0)
            {
                _connectionsByUser.Remove(userId);
            }
        }
    }

    public IReadOnlyList<string> ConnectionsOf(Guid userId)
    {
        lock (_gate)
        {
            return _connectionsByUser.TryGetValue(userId, out var connections)
                ? connections.ToList()
                : Array.Empty<string>();
        }
    }
}
