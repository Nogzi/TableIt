using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using TableItShared.Models;
using TableItWeb.Controllers;
using TableItWeb.Data;
using TableItWeb.Hubs;
using TableItWeb.Tests.Infrastructure;

namespace TableItWeb.Tests.Controllers;

public class OrderStatusTests : IDisposable
{
    private readonly TestDb _db = new();
    private readonly FakeHubContext _hub = new();
    private readonly OrderController _controller;

    public OrderStatusTests() => _controller = new OrderController(_db.Context, _hub);

    public void Dispose() => _db.Dispose();

    private Order AddOrder()
    {
        var table = _db.AddTable(1);
        var past = DateTime.UtcNow.AddMinutes(-10);
        var order = new Order
        {
            TableId = table.Id, TableNumber = 1, CreatedAt = past, UpdatedAt = past, Status = OrderStatus.New,
            Lines = { new OrderLine { MenuItemId = 1, Name = "X", UnitPrice = 1m, Quantity = 1 } }
        };
        _db.Context.Orders.Add(order);
        _db.Context.SaveChanges();
        return order;
    }

    [Fact]
    public async Task UpdateStatus_WalkingThroughWorkflow_PersistsEachStatusAndBroadcastsEachStep()
    {
        var order = AddOrder();
        var previousUpdatedAt = order.UpdatedAt;
        var steps = new[] { OrderStatus.InProgress, OrderStatus.Ready, OrderStatus.Served };

        for (var i = 0; i < steps.Length; i++)
        {
            var result = await _controller.UpdateStatus(order.Id, new UpdateOrderStatusRequest(steps[i]));

            var returned = result.ValueOrFail();
            Assert.Equal(steps[i], returned.Status);
            Assert.True(returned.UpdatedAt > previousUpdatedAt);
            previousUpdatedAt = returned.UpdatedAt;

            using var ctx = _db.NewContext();
            Assert.Equal(steps[i], ctx.Orders.Single().Status);

            Assert.Equal(i + 1, _hub.Sent.Count);
            Assert.Equal("OrderUpdated", _hub.Sent[i].Method);
            var broadcast = Assert.IsType<Order>(Assert.Single(_hub.Sent[i].Args));
            Assert.Equal(steps[i], broadcast.Status);
        }
    }

    [Fact]
    public async Task UpdateStatus_Cancelled_SetsStatusAndBroadcasts()
    {
        var order = AddOrder();

        var result = await _controller.UpdateStatus(order.Id, new UpdateOrderStatusRequest(OrderStatus.Cancelled));

        Assert.Equal(OrderStatus.Cancelled, result.ValueOrFail().Status);
        using var ctx = _db.NewContext();
        Assert.Equal(OrderStatus.Cancelled, ctx.Orders.Single().Status);
        Assert.Equal("OrderUpdated", Assert.Single(_hub.Sent).Method);
    }

    [Fact]
    public async Task UpdateStatus_UpdatedAtIsRefreshedButCreatedAtIsNot()
    {
        var order = AddOrder();
        var createdAt = order.CreatedAt;

        var result = await _controller.UpdateStatus(order.Id, new UpdateOrderStatusRequest(OrderStatus.InProgress));

        var returned = result.ValueOrFail();
        Assert.Equal(createdAt, returned.CreatedAt);
        Assert.Equal(DateTimeKind.Utc, returned.UpdatedAt.Kind);
        Assert.True((DateTime.UtcNow - returned.UpdatedAt) < TimeSpan.FromMinutes(1));
    }

    [Fact]
    public async Task UpdateStatus_ServerClockSteppedBack_UpdatedAtStillAdvances()
    {
        var order = AddOrder();
        // As if the order was last changed before the server clock was set back an hour.
        var previous = DateTime.UtcNow.AddHours(1);
        order.UpdatedAt = previous;
        _db.Context.SaveChanges();

        var result = await _controller.UpdateStatus(order.Id, new UpdateOrderStatusRequest(OrderStatus.InProgress));

        // The screens compare UpdatedAt in whole milliseconds, so it must advance at that precision.
        static long Milliseconds(DateTime t) => t.Ticks / TimeSpan.TicksPerMillisecond;
        Assert.True(Milliseconds(result.ValueOrFail().UpdatedAt) > Milliseconds(previous));
        using var ctx = _db.NewContext();
        Assert.True(Milliseconds(ctx.Orders.Single().UpdatedAt) > Milliseconds(previous));
    }

    [Fact]
    public async Task UpdateStatus_ReturnedOrderStillContainsLines()
    {
        var order = AddOrder();

        var result = await _controller.UpdateStatus(order.Id, new UpdateOrderStatusRequest(OrderStatus.InProgress));

        Assert.Single(result.ValueOrFail().Lines);
    }

    [Fact]
    public async Task UpdateStatus_UnknownId_ReturnsNotFoundWithoutBroadcast()
    {
        var result = await _controller.UpdateStatus(777, new UpdateOrderStatusRequest(OrderStatus.Ready));

        Assert.IsType<NotFoundResult>(result.Result);
        Assert.Empty(_hub.Sent);
    }

    private Order AddOrderWithStatus(OrderStatus status)
    {
        var order = AddOrder();
        order.Status = status;
        _db.Context.SaveChanges();
        return order;
    }

    public static IEnumerable<object[]> Transitions()
    {
        var allowed = new Dictionary<OrderStatus, OrderStatus[]>
        {
            [OrderStatus.New] = new[] { OrderStatus.InProgress, OrderStatus.Cancelled },
            [OrderStatus.InProgress] = new[] { OrderStatus.Ready, OrderStatus.New, OrderStatus.Cancelled },
            [OrderStatus.Ready] = new[] { OrderStatus.Served, OrderStatus.InProgress, OrderStatus.Cancelled },
            [OrderStatus.Served] = new[] { OrderStatus.Ready },
            [OrderStatus.Cancelled] = Array.Empty<OrderStatus>()
        };
        foreach (var from in Enum.GetValues<OrderStatus>())
            foreach (var to in Enum.GetValues<OrderStatus>())
                if (from != to)
                    yield return new object[] { from, to, allowed[from].Contains(to) };
    }

    [Theory]
    [MemberData(nameof(Transitions))]
    public async Task UpdateStatus_TransitionTable_AllowsOrRejects(OrderStatus from, OrderStatus to, bool allowed)
    {
        var order = AddOrderWithStatus(from);

        var result = await _controller.UpdateStatus(order.Id, new UpdateOrderStatusRequest(to));

        using var ctx = _db.NewContext();
        if (allowed)
        {
            Assert.Equal(to, result.ValueOrFail().Status);
            Assert.Equal(to, ctx.Orders.Single().Status);
            Assert.Single(_hub.Sent);
        }
        else
        {
            var conflict = Assert.IsType<ConflictObjectResult>(result.Result);
            Assert.Equal(409, conflict.StatusCode);
            Assert.Contains(from.ToString(), (string)conflict.Value!);
            Assert.Equal(from, ctx.Orders.Single().Status);
            Assert.Empty(_hub.Sent);
        }
    }

    [Theory]
    [InlineData(OrderStatus.New)]
    [InlineData(OrderStatus.Served)]
    [InlineData(OrderStatus.Cancelled)]
    public async Task UpdateStatus_SameStatus_IsNoOpOkWithoutBroadcast(OrderStatus status)
    {
        var order = AddOrderWithStatus(status);
        var updatedAt = order.UpdatedAt;

        var result = await _controller.UpdateStatus(order.Id, new UpdateOrderStatusRequest(status));

        Assert.Equal(status, result.ValueOrFail().Status);
        Assert.Empty(_hub.Sent);
        using var ctx = _db.NewContext();
        Assert.Equal(updatedAt, ctx.Orders.Single().UpdatedAt);
    }

    // ---- Simultaneous changes ----
    // TestDb shares one in-memory connection, which cannot hold two competing writers. These tests use a database
    // file with one connection per request, as in production.

    [Theory]
    [InlineData(OrderStatus.New, OrderStatus.Cancelled, OrderStatus.InProgress)]
    [InlineData(OrderStatus.Ready, OrderStatus.Served, OrderStatus.Cancelled)]
    public async Task UpdateStatus_SimultaneousOutdatedChange_Gets409AndKeepsTheNewerStatus(
        OrderStatus from, OrderStatus first, OrderStatus outdated)
    {
        using var db = new FileDb();
        var id = db.AddOrder(from);

        var (firstResult, secondResult, firstHub, secondHub) = await RunOverlapping(db, id, first, outdated);

        Assert.Equal(first, firstResult.ValueOrFail().Status);
        var conflict = Assert.IsType<ConflictObjectResult>(secondResult.Result);
        Assert.Contains(first.ToString(), (string)conflict.Value!);
        using var ctx = db.NewContext();
        Assert.Equal(first, ctx.Orders.Single().Status);
        Assert.Single(firstHub.Sent);
        Assert.Empty(secondHub.Sent);
    }

    [Fact]
    public async Task UpdateStatus_SimultaneousSameChange_IsAppliedAndBroadcastOnce()
    {
        using var db = new FileDb();
        var id = db.AddOrder(OrderStatus.New);

        var (firstResult, secondResult, firstHub, secondHub) =
            await RunOverlapping(db, id, OrderStatus.InProgress, OrderStatus.InProgress);

        Assert.Equal(OrderStatus.InProgress, firstResult.ValueOrFail().Status);
        Assert.Equal(OrderStatus.InProgress, secondResult.ValueOrFail().Status);
        Assert.Single(firstHub.Sent);
        Assert.Empty(secondHub.Sent);
    }

    [Fact]
    public async Task UpdateStatus_Broadcasts_OnlyAfterTheChangeIsCommitted()
    {
        using var db = new FileDb();
        var id = db.AddOrder(OrderStatus.New);
        OrderStatus? visibleToOthers = null;
        var hub = new ProbeHubContext(() =>
        {
            using var other = db.NewContext();
            visibleToOthers = other.Orders.Single().Status;
        });
        using var context = db.NewContext();

        await new OrderController(context, hub).UpdateStatus(id, new UpdateOrderStatusRequest(OrderStatus.InProgress));

        Assert.Equal(OrderStatus.InProgress, visibleToOthers);
    }

    /// <summary>
    /// Sends the second request after the first has read the order and before it has written it.
    /// </summary>
    private static async Task<(ActionResult<Order> First, ActionResult<Order> Second, FakeHubContext FirstHub,
        FakeHubContext SecondHub)> RunOverlapping(FileDb db, int id, OrderStatus first, OrderStatus second)
    {
        var firstHub = new FakeHubContext();
        var secondHub = new FakeHubContext();
        using var secondContext = db.NewContext();
        Task<ActionResult<Order>>? secondRequest = null;
        var pause = new BeforeSave(async () =>
        {
            secondRequest = Task.Run(() => new OrderController(secondContext, secondHub)
                .UpdateStatus(id, new UpdateOrderStatusRequest(second)));
            // Long enough for the second request to finish if nothing holds it back.
            await Task.WhenAny(secondRequest, Task.Delay(TimeSpan.FromSeconds(2)));
        });
        using var firstContext = db.NewContext(pause);

        var firstResult = await new OrderController(firstContext, firstHub)
            .UpdateStatus(id, new UpdateOrderStatusRequest(first));

        Assert.NotNull(secondRequest);
        return (firstResult, await secondRequest, firstHub, secondHub);
    }

    private sealed class FileDb : IDisposable
    {
        private readonly string _path = Path.Combine(Path.GetTempPath(), $"tableit-race-{Guid.NewGuid():N}.db");

        public FileDb()
        {
            using var context = NewContext();
            context.Database.EnsureCreated();
            context.Database.ExecuteSqlRaw("PRAGMA journal_mode=WAL;");
        }

        public TableItDbContext NewContext(params IInterceptor[] interceptors) =>
            new(new DbContextOptionsBuilder<TableItDbContext>()
                .UseSqlite($"Data Source={_path};Default Timeout=10")
                .AddInterceptors(interceptors)
                .Options);

        public int AddOrder(OrderStatus status)
        {
            using var context = NewContext();
            var now = DateTime.UtcNow;
            var order = new Order { TableId = 1, TableNumber = 1, CreatedAt = now, UpdatedAt = now, Status = status };
            context.Orders.Add(order);
            context.SaveChanges();
            return order.Id;
        }

        public void Dispose()
        {
            SqliteConnection.ClearAllPools();
            foreach (var suffix in new[] { "", "-wal", "-shm" })
                File.Delete(_path + suffix);
        }
    }

    private sealed class BeforeSave(Func<Task> action) : SaveChangesInterceptor
    {
        public override async ValueTask<InterceptionResult<int>> SavingChangesAsync(
            DbContextEventData eventData, InterceptionResult<int> result, CancellationToken cancellationToken = default)
        {
            await action();
            return result;
        }
    }

    /// <summary>Runs a check at the moment of each broadcast to all clients.</summary>
    private sealed class ProbeHubContext(Action onSend) : IHubContext<RestaurantHub>, IHubClients, IClientProxy
    {
        public IHubClients Clients => this;
        public IGroupManager Groups => throw new NotSupportedException();
        public IClientProxy All => this;

        public Task SendCoreAsync(string method, object?[] args, CancellationToken cancellationToken = default)
        {
            onSend();
            return Task.CompletedTask;
        }

        IClientProxy IHubClients<IClientProxy>.AllExcept(IReadOnlyList<string> excluded) => throw new NotSupportedException();
        IClientProxy IHubClients<IClientProxy>.Client(string connectionId) => throw new NotSupportedException();
        IClientProxy IHubClients<IClientProxy>.Clients(IReadOnlyList<string> connectionIds) => throw new NotSupportedException();
        IClientProxy IHubClients<IClientProxy>.Group(string groupName) => throw new NotSupportedException();
        IClientProxy IHubClients<IClientProxy>.GroupExcept(string groupName, IReadOnlyList<string> excluded) => throw new NotSupportedException();
        IClientProxy IHubClients<IClientProxy>.Groups(IReadOnlyList<string> groupNames) => throw new NotSupportedException();
        IClientProxy IHubClients<IClientProxy>.User(string userId) => throw new NotSupportedException();
        IClientProxy IHubClients<IClientProxy>.Users(IReadOnlyList<string> userIds) => throw new NotSupportedException();
    }
}
