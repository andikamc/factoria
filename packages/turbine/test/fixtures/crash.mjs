// A worker that fails while starting, before it ever listens.
throw new Error('turbine fixture: crash on start')
